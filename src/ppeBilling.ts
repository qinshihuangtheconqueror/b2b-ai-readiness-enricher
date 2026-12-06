/**
 * Pay-Per-Event billing ledger with a hard budget guard.
 *
 * - Money is tracked in integer micro-USD (no float drift, never overshoots).
 * - `reserve` -> `commit`/`release` makes concurrent MCP calls race-safe: the
 *   budget is held the moment a call starts, so N parallel calls can never
 *   exceed `maxChargeUsd`.
 * - Apify profit formula: profitUsd = 0.8 * revenueUsd - estimatedComputeUsd.
 */
import type { ApifyRuntimeAdapter } from './runtimeAdapter';

export type PpeEventName = 'actor-start' | 'company-enriched';

export interface PpeEventDef {
  priceUsd: number;
  /** true: Apify bills this synthetic event itself; we only mirror it in the ledger. */
  platformManaged: boolean;
}

export const PPE_EVENTS: Record<PpeEventName, PpeEventDef> = {
  'actor-start': { priceUsd: 0.00005, platformManaged: true },
  'company-enriched': { priceUsd: 0.015, platformManaged: false }, // $15 / 1,000 companies
};

export const APIFY_REVENUE_SHARE = 0.8;
/** Conservative: ~10x a measured 256 MB x ~6 s run (~$0.00003) incl. Standby idle share. */
export const DEFAULT_COMPUTE_USD_PER_COMPANY = 0.00025;

const MICRO = 1_000_000;
const MAX_LEDGER_ENTRIES = 1000;
export const toMicro = (usd: number): number => Math.round(usd * MICRO);
const fromMicro = (m: number): number => m / MICRO;

export function apifyProfitUsd(revenueUsd: number, estimatedComputeUsd: number): number {
  return APIFY_REVENUE_SHARE * revenueUsd - estimatedComputeUsd;
}

export interface LedgerEntry {
  event: PpeEventName;
  count: number;
  usd: number;
  ref?: string;
}

export interface Reservation {
  readonly id: number;
  readonly event: PpeEventName;
  readonly count: number;
  readonly micro: number;
}

export type ChargeOutcome =
  | { charged: true; usd: number; platformLimitReached: boolean }
  | { charged: false; reason: 'adapter_error' | 'already_settled' | 'limit_reached'; message?: string };

export interface LedgerSummary {
  maxChargeUsd: number;
  revenueUsd: number;
  remainingBudgetUsd: number;
  estimatedComputeUsd: number;
  profitUsd: number;
  netMarginPct: number | null;
  billableEvents: Record<PpeEventName, number>;
  entries: LedgerEntry[];
  budgetExhausted: boolean;
}

export interface LedgerOptions {
  maxChargeUsd: number;
  /**
   * Long-lived Standby containers have no local lifetime cap: the platform's
   * per-run limit (eventChargeLimitReached / chargedCount) is authoritative.
   * Only honored together with a non-finite maxChargeUsd.
   */
  allowUnbounded?: boolean;
  prices?: Partial<Record<PpeEventName, number>>;
  computeUsdPerCompany?: number;
  adapter?: Pick<ApifyRuntimeAdapter, 'charge'> | null;
}

export class PpeLedger {
  readonly maxChargeUsd: number;
  readonly computeUsdPerCompany: number;
  private readonly maxMicro: number;
  readonly unbounded: boolean;
  private readonly price: Record<PpeEventName, number>;
  private readonly adapter: Pick<ApifyRuntimeAdapter, 'charge'> | null;
  private chargedMicro = 0;
  private pendingMicro = 0;
  private computeMicro = 0;
  private nextId = 1;
  private readonly open = new Map<number, Reservation>();
  private readonly entries: LedgerEntry[] = [];
  private readonly counts: Record<PpeEventName, number> = { 'actor-start': 0, 'company-enriched': 0 };
  private platformLimitReached = false;

  constructor(opts: LedgerOptions) {
    // Fail closed: NaN / negative / non-finite budget means "charge nothing".
    const unbounded = opts.allowUnbounded === true && opts.maxChargeUsd === Number.POSITIVE_INFINITY && !!opts.adapter;
    this.unbounded = unbounded;
    this.maxChargeUsd = unbounded
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(opts.maxChargeUsd) && opts.maxChargeUsd > 0 ? opts.maxChargeUsd : 0;
    this.maxMicro = unbounded ? Number.MAX_SAFE_INTEGER : toMicro(this.maxChargeUsd);
    this.computeUsdPerCompany = opts.computeUsdPerCompany ?? DEFAULT_COMPUTE_USD_PER_COMPANY;
    this.adapter = opts.adapter ?? null;
    this.price = {
      'actor-start': toMicro(opts.prices?.['actor-start'] ?? PPE_EVENTS['actor-start'].priceUsd),
      'company-enriched': toMicro(opts.prices?.['company-enriched'] ?? PPE_EVENTS['company-enriched'].priceUsd),
    };
  }

  priceUsd(event: PpeEventName): number {
    return fromMicro(this.price[event]);
  }

  remainingUsd(): number {
    if (this.unbounded) return Number.POSITIVE_INFINITY;
    return fromMicro(Math.max(0, this.maxMicro - this.chargedMicro - this.pendingMicro));
  }

  canCharge(event: PpeEventName, count = 1): boolean {
    if (this.platformLimitReached || !Number.isInteger(count) || count < 1) return false;
    return this.chargedMicro + this.pendingMicro + this.price[event] * count <= this.maxMicro;
  }

  /** Holds budget for an upcoming charge. Returns null when it would exceed the cap. */
  reserve(event: PpeEventName, count = 1): Reservation | null {
    if (!this.canCharge(event, count)) return null;
    const micro = this.price[event] * count;
    const r: Reservation = { id: this.nextId++, event, count, micro };
    this.pendingMicro += micro;
    this.open.set(r.id, r);
    return r;
  }

  release(r: Reservation): void {
    if (this.open.delete(r.id)) this.pendingMicro -= r.micro;
  }

  async commit(r: Reservation, ref?: string): Promise<ChargeOutcome> {
    if (!this.open.has(r.id)) return { charged: false, reason: 'already_settled' };
    const def = PPE_EVENTS[r.event];
    let confirmed = r.count;
    let limitReached = false;
    if (this.adapter && !def.platformManaged) {
      try {
        const res = await this.adapter.charge(r.event, r.count);
        limitReached = Boolean(res?.eventChargeLimitReached);
        // Trust the platform's chargedCount: fewer than requested => limit hit, nothing (or only part) was charged.
        if (typeof res?.chargedCount === 'number') confirmed = Math.max(0, Math.min(r.count, Math.floor(res.chargedCount)));
      } catch (e) {
        this.release(r);
        return { charged: false, reason: 'adapter_error', message: (e as Error).message };
      }
    }
    this.open.delete(r.id);
    this.pendingMicro -= r.micro;
    if (confirmed > 0) {
      const micro = this.price[r.event] * confirmed;
      this.chargedMicro += micro;
      this.counts[r.event] += confirmed;
      this.entries.push({ event: r.event, count: confirmed, usd: fromMicro(micro), ...(ref ? { ref } : {}) });
      if (this.entries.length > MAX_LEDGER_ENTRIES) this.entries.shift(); // bounded memory in long-lived Standby
    }
    if (limitReached || confirmed < r.count) this.platformLimitReached = true;
    if (confirmed < r.count) {
      return { charged: false, reason: 'limit_reached', message: `platform charged ${confirmed}/${r.count}` };
    }
    return { charged: true, usd: fromMicro(r.micro), platformLimitReached: limitReached };
  }

  /** Convenience: reserve + commit. Returns null if the budget would be exceeded. */
  async charge(event: PpeEventName, count = 1, ref?: string): Promise<ChargeOutcome | null> {
    const r = this.reserve(event, count);
    return r ? this.commit(r, ref) : null;
  }

  recordCompute(usd: number): void {
    if (Number.isFinite(usd) && usd > 0) this.computeMicro += toMicro(usd);
  }

  summary(): LedgerSummary {
    const revenueUsd = fromMicro(this.chargedMicro);
    const estimatedComputeUsd = fromMicro(this.computeMicro);
    const profitUsd = apifyProfitUsd(revenueUsd, estimatedComputeUsd);
    return {
      maxChargeUsd: this.maxChargeUsd,
      revenueUsd,
      remainingBudgetUsd: this.remainingUsd(),
      estimatedComputeUsd,
      profitUsd,
      netMarginPct: revenueUsd > 0 ? (profitUsd / revenueUsd) * 100 : null,
      billableEvents: { ...this.counts },
      entries: this.entries.map((e) => ({ ...e })),
      budgetExhausted: this.platformLimitReached || !this.canCharge('company-enriched', 1),
    };
  }
}
