/**
 * Dual-mode entrypoint.
 *   1. Apify Actor / Standby (the `apify` SDK is loaded dynamically, never statically).
 *   2. Standalone CLI:  node --import tsx src/main.ts stripe.com openai.com --json
 *                       node --import tsx src/main.ts --input INPUT.json
 *
 * `runB2bActor()` is exported for unit tests and live smoke tests.
 */
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { ExtractorDeps } from './extractor';
import { processDomain, isUnbilledCost, type DomainOutcome } from './enrichService';
import { startMcpServer } from './mcpServer';
import { PpeLedger, type LedgerSummary } from './ppeBilling';
import type { ApifyRuntimeAdapter } from './runtimeAdapter';

export const MAX_DOMAINS_PER_RUN = 500;
export const DEFAULT_MAX_CHARGE_USD = 1;
/** Abort the batch after this many consecutive unbilled-cost domains (tarpits / dead hosts). */
export const MAX_UNREACHABLE_STREAK = 25;
const CONCURRENCY = 4;

export interface RunB2bOptions {
  domains: string[];
  maxChargeUsd?: number;
  adapter?: ApifyRuntimeAdapter | null;
  extractor?: ExtractorDeps;
  computeUsdPerCompany?: number;
  maxUnreachableStreak?: number;
}

export interface RunB2bResult {
  results: DomainOutcome[];
  billing: LedgerSummary;
  circuitBreakerTripped: boolean;
  pushFailures: number;
}

export function effectiveBudget(requested: number | undefined, adapter?: ApifyRuntimeAdapter | null): number {
  const asked = typeof requested === 'number' && Number.isFinite(requested) ? requested : DEFAULT_MAX_CHARGE_USD;
  const platform = adapter?.maxTotalChargeUsd();
  return typeof platform === 'number' && Number.isFinite(platform) ? Math.min(asked, platform) : asked;
}

function toDatasetItem(r: DomainOutcome): Record<string, unknown> {
  return { input: r.input, status: r.status, billed: r.billed, chargedUsd: r.chargedUsd, message: r.message ?? null, ...(r.enrichment ?? {}) };
}

export async function runB2bActor(opts: RunB2bOptions): Promise<RunB2bResult> {
  const adapter = opts.adapter ?? null;
  const ledger = new PpeLedger({
    maxChargeUsd: effectiveBudget(opts.maxChargeUsd, adapter),
    computeUsdPerCompany: opts.computeUsdPerCompany,
    adapter,
  });
  const maxStreak = opts.maxUnreachableStreak ?? MAX_UNREACHABLE_STREAK;
  const domains = [...new Set(opts.domains.map((d) => String(d).trim()).filter(Boolean))].slice(0, MAX_DOMAINS_PER_RUN);
  const results: DomainOutcome[] = new Array(domains.length);
  let next = 0;
  let streak = 0;
  let tripped = false;
  let pushFailures = 0;

  // Each item is pushed to the dataset right after its charge settles, so a crash
  // or timeout can never leave a user billed for data they did not receive.
  const push = async (item: DomainOutcome) => {
    if (!adapter) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await adapter.pushData([toDatasetItem(item)]);
        return;
      } catch {
        /* retry once */
      }
    }
    pushFailures++;
  };

  const worker = async () => {
    while (next < domains.length) {
      const i = next++;
      if (tripped) {
        results[i] = {
          input: domains[i], status: 'skipped_circuit_breaker', billed: false, chargedUsd: 0,
          message: `aborted: ${maxStreak} consecutive unreachable/failed domains; not fetched`,
        };
      } else {
        results[i] = await processDomain(domains[i], ledger, opts.extractor);
        if (results[i].billed) streak = 0;
        else if (isUnbilledCost(results[i])) {
          streak++;
          if (streak >= maxStreak) tripped = true;
        }
      }
      await push(results[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, domains.length) }, worker));
  return { results, billing: ledger.summary(), circuitBreakerTripped: tripped, pushFailures };
}


/* ----------------------------------------------------------- input parsing */

export interface ActorInput {
  domains: string[];
  maxChargeUsd?: number;
}

export function parseInput(raw: unknown): ActorInput {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(o.domains) ? o.domains : typeof o.domains === 'string' ? o.domains.split(/[\s,;]+/) : [];
  const domains = list.filter((d): d is string => typeof d === 'string' && d.trim() !== '');
  const maxChargeUsd = typeof o.maxChargeUsd === 'number' ? o.maxChargeUsd : undefined;
  return { domains, maxChargeUsd };
}

/* --------------------------------------------------- dynamic Apify adapter */

interface ApifyActorLike {
  init(): Promise<void>;
  exit(): Promise<void>;
  getInput(): Promise<unknown>;
  pushData(items: unknown): Promise<void>;
  charge(o: { eventName: string; count: number }): Promise<{ eventChargeLimitReached?: boolean; chargedCount?: number } | undefined>;
  config?: { get(key: string): unknown };
}

/** Loads the `apify` SDK only at runtime; returns null if it is not installed. */
export async function loadApifyAdapter(env: NodeJS.ProcessEnv = process.env): Promise<ApifyRuntimeAdapter | null> {
  const pkg = 'apify';
  let Actor: ApifyActorLike | undefined;
  try {
    const mod = (await import(/* @vite-ignore */ pkg)) as { Actor?: ApifyActorLike; default?: { Actor?: ApifyActorLike } };
    Actor = mod.Actor ?? mod.default?.Actor;
  } catch {
    return null;
  }
  if (!Actor) return null;
  await Actor.init();
  const standby = () => Actor?.config?.get('metaOrigin') === 'STANDBY' || env.APIFY_META_ORIGIN === 'STANDBY';
  const cfgPort = () => Number(Actor?.config?.get('standbyPort') ?? env.ACTOR_STANDBY_PORT ?? env.ACTOR_WEB_SERVER_PORT ?? 4321);
  return {
    getInput: () => Actor!.getInput(),
    pushData: (items) => Actor!.pushData(items),
    charge: async (eventName, count) => {
      const r = await Actor!.charge({ eventName, count });
      const limit = Boolean(r?.eventChargeLimitReached);
      // Dev escape hatch: runs without PPE pricing report chargedCount 0; allow them to deliver results.
      if (env.B2B_ALLOW_UNBILLED === '1') return { eventChargeLimitReached: limit, chargedCount: count };
      // Missing chargedCount from the SDK is NOT assumed to mean "charged": fail closed.
      return { eventChargeLimitReached: limit, chargedCount: typeof r?.chargedCount === 'number' ? r.chargedCount : 0 };
    },
    isStandby: standby,
    standbyPort: cfgPort,
    maxTotalChargeUsd: () => {
      const v = Number(env.ACTOR_MAX_TOTAL_CHARGE_USD);
      return env.ACTOR_MAX_TOTAL_CHARGE_USD && Number.isFinite(v) ? v : undefined;
    },
    exit: () => Actor!.exit(),
  };
}

/* ------------------------------------------------------------------- CLI */

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function findLocalInput(explicit?: string): unknown | undefined {
  const candidates = [explicit, 'INPUT.json', 'storage/key_value_stores/default/INPUT.json'].filter((p): p is string => Boolean(p));
  for (const p of candidates) if (existsSync(p)) return readJsonFile(p);
  return undefined;
}

const USAGE = `b2b-ai-readiness-enricher
  node --import tsx src/main.ts <domain...> [--json] [--max-charge-usd=1]
  node --import tsx src/main.ts --input INPUT.json [--json]
  (on Apify: runs as Actor / Standby MCP server on /mcp)`;

export async function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const flags = argv.filter((a) => a.startsWith('--'));
  const positional = argv.filter((a) => !a.startsWith('--'));
  const flag = (name: string) => flags.find((f) => f.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
  if (flags.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  const json = flags.includes('--json');
  const cliMax = flag('max-charge-usd') !== undefined ? Number(flag('max-charge-usd')) : undefined;
  const inputIdx = argv.indexOf('--input');
  const inputPath = flag('input') ?? (inputIdx >= 0 ? argv[inputIdx + 1] : undefined);
  const domainArgs = positional.filter((p) => p !== inputPath);

  const printLocal = (r: RunB2bResult) => {
    if (json) console.log(JSON.stringify(r, null, 2));
    else {
      for (const o of r.results) {
        console.log(`${o.input}: ${o.status}${o.enrichment ? ` readiness=${o.enrichment.readiness.score}/100` : ''}${o.message ? ` (${o.message})` : ''}`);
      }
      console.log(`billed $${r.billing.revenueUsd.toFixed(4)} | est. profit $${r.billing.profitUsd.toFixed(4)}`);
    }
  };

  // Standalone CLI: explicit domains, or --json / --input.
  if (domainArgs.length > 0 || json || inputPath) {
    const fileInput = domainArgs.length === 0 ? findLocalInput(inputPath) : undefined;
    const parsed = domainArgs.length > 0 ? { domains: domainArgs, maxChargeUsd: cliMax } : parseInput(fileInput);
    if (parsed.domains.length === 0) {
      console.error(USAGE);
      return 2;
    }
    printLocal(await runB2bActor({ domains: parsed.domains, maxChargeUsd: cliMax ?? parsed.maxChargeUsd }));
    return 0;
  }

  // Apify mode (dynamic SDK import) with local JSON fallback.
  const adapter = await loadApifyAdapter(env);
  if (!adapter) {
    const local = findLocalInput();
    const parsed = parseInput(local);
    if (parsed.domains.length === 0) {
      console.error(USAGE);
      return 2;
    }
    printLocal(await runB2bActor({ domains: parsed.domains, maxChargeUsd: parsed.maxChargeUsd }));
    return 0;
  }
  if (adapter.isStandby()) {
    // Long-lived container: no lifetime cap of our own. The platform's per-run limit
    // (ACTOR_MAX_TOTAL_CHARGE_USD, eventChargeLimitReached, chargedCount) is authoritative.
    const platformCap = adapter.maxTotalChargeUsd();
    const ledger = new PpeLedger({
      maxChargeUsd: typeof platformCap === 'number' ? platformCap : Number.POSITIVE_INFINITY,
      allowUnbounded: typeof platformCap !== 'number',
      adapter,
    });
    const srv = await startMcpServer(adapter.standbyPort(), { ledger });
    console.log(`MCP server listening on :${srv.port} (POST /mcp)`);
    return new Promise<number>(() => undefined); // run until the platform stops the container
  }
  const input = parseInput(await adapter.getInput());
  if (input.domains.length === 0) {
    console.error('Input "domains" is empty.');
    await adapter.exit();
    return 2;
  }
  const result = await runB2bActor({ domains: input.domains, maxChargeUsd: input.maxChargeUsd, adapter });
  console.log(`Done: ${result.results.length} domains, billed $${result.billing.revenueUsd.toFixed(4)}`);
  await adapter.exit();
  return 0;
}

const invoked = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invoked && import.meta.url === invoked) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  );
}
