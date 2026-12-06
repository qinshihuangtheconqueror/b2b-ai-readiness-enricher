/**
 * Deterministic B2B "AI-readiness" extractor.
 *
 * Fetches only public, conventional documents (/, /llms.txt, /robots.txt,
 * /pricing) through the SSRF-safe fetcher and parses them with plain regex /
 * string rules (no LLM, no JS execution). HTTP 401/403/429 are recorded as
 * "blocked", 404/410 as "missing" - we NEVER try to bypass a block.
 */
import {
  DEFAULT_USER_AGENT,
  SsrfError,
  safeFetch,
  validatePublicUrl,
  type SafeFetchOptions,
  type SafeFetchResult,
} from './ssrfGuard';

export type Fetcher = (url: string) => Promise<SafeFetchResult>;

export const OUR_ROBOTS_TOKEN = 'moneycatb2benricher';
export const AI_CRAWLERS = ['GPTBot', 'ClaudeBot', 'PerplexityBot'] as const;
export type AiCrawler = (typeof AI_CRAWLERS)[number];

export type DocState = 'ok' | 'missing' | 'blocked' | 'error' | 'ssrf_blocked' | 'skipped_robots';

export interface DocStatus {
  path: string;
  state: DocState;
  httpStatus: number | null;
  finalUrl: string | null;
  bytes: number;
  truncated: boolean;
  note?: string;
}

/* ------------------------------------------------------------- utilities */

export function htmlToText(html: string): string {
  const stripped = html
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  return stripped
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => safeCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&dollar;/gi, '$')
    .replace(/&euro;/gi, '€')
    .replace(/&pound;/gi, '£')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
}

function looksLikeHtml(body: string, contentType: string | null): boolean {
  if (contentType && /html/i.test(contentType)) return true;
  return /^\s*(<!doctype html|<html|<head|<body)/i.test(body);
}

export function classifyDoc(path: string, r: SafeFetchResult): DocStatus {
  const base = {
    path,
    httpStatus: r.status,
    finalUrl: r.finalUrl,
    bytes: Buffer.byteLength(r.body, 'utf8'),
    truncated: r.truncated,
  };
  if (r.error) {
    if (r.error.code === 'ssrf_blocked') return { ...base, state: 'ssrf_blocked', note: r.error.message };
    return { ...base, state: 'error', note: `${r.error.code}: ${r.error.message}` };
  }
  const s = r.status ?? 0;
  if (s >= 200 && s < 300) return { ...base, state: 'ok' };
  if (s === 404 || s === 410) return { ...base, state: 'missing' };
  if (s === 401 || s === 403 || s === 429 || s === 451) {
    return { ...base, state: 'blocked', note: `HTTP ${s}: access refused by the site; not bypassed` };
  }
  return { ...base, state: 'error', note: `HTTP ${s}` };
}

/* ------------------------------------------------------------ robots.txt */

interface RobotsRule {
  allow: boolean;
  path: string;
}
interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

export function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let cur: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else if ((key === 'allow' || key === 'disallow') && cur) {
      cur.rules.push({ allow: key === 'allow', path: val });
      lastWasAgent = false;
    } else {
      lastWasAgent = false;
    }
  }
  return groups;
}

function pickGroup(groups: RobotsGroup[], agent: string): { group: RobotsGroup | null; source: 'specific' | 'wildcard' | 'default' } {
  const a = agent.toLowerCase();
  const specific = groups.filter((g) => g.agents.includes(a));
  if (specific.length) return { group: { agents: [a], rules: specific.flatMap((g) => g.rules) }, source: 'specific' };
  const star = groups.filter((g) => g.agents.includes('*'));
  if (star.length) return { group: { agents: ['*'], rules: star.flatMap((g) => g.rules) }, source: 'wildcard' };
  return { group: null, source: 'default' };
}

function ruleMatches(rulePath: string, path: string): number {
  // returns match length or -1. Supports * and $ per RFC 9309.
  if (rulePath === '') return -1;
  const anchored = rulePath.endsWith('$');
  const body = anchored ? rulePath.slice(0, -1) : rulePath;
  const re = new RegExp(`^${body.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}${anchored ? '$' : ''}`);
  return re.test(path) ? body.length : -1;
}

export function robotsAllows(groups: RobotsGroup[], agent: string, path: string): boolean {
  const { group } = pickGroup(groups, agent);
  if (!group) return true;
  let best = -1;
  let allowed = true;
  for (const rule of group.rules) {
    const len = ruleMatches(rule.path, path);
    if (len < 0) continue;
    if (len > best || (len === best && rule.allow)) {
      best = len;
      allowed = rule.allow;
    }
  }
  return allowed;
}

export type CrawlerPolicy = 'allowed' | 'partially_restricted' | 'blocked' | 'allowed_by_default' | 'unknown_no_robots';
export interface CrawlerStatus {
  policy: CrawlerPolicy;
  source: 'specific' | 'wildcard' | 'default' | 'none';
  disallowRules: string[];
}

export function analyzeAiCrawlers(robotsText: string | null): Record<AiCrawler, CrawlerStatus> {
  const out = {} as Record<AiCrawler, CrawlerStatus>;
  const groups = robotsText === null ? null : parseRobots(robotsText);
  for (const bot of AI_CRAWLERS) {
    if (!groups) {
      out[bot] = { policy: 'unknown_no_robots', source: 'none', disallowRules: [] };
      continue;
    }
    const { group, source } = pickGroup(groups, bot);
    if (!group) {
      out[bot] = { policy: 'allowed_by_default', source, disallowRules: [] };
      continue;
    }
    const disallows = group.rules.filter((r) => !r.allow && r.path !== '').map((r) => r.path);
    let policy: CrawlerPolicy = 'allowed';
    if (!robotsAllows(groups, bot, '/')) policy = 'blocked';
    else if (disallows.length > 0) policy = 'partially_restricted';
    out[bot] = { policy, source, disallowRules: disallows.slice(0, 10) };
  }
  return out;
}

/* -------------------------------------------------------------- llms.txt */

export interface LlmsTxtInfo {
  present: boolean;
  url: string | null;
  title: string | null;
  summary: string | null;
  sections: string[];
  linkCount: number;
}

export function parseLlmsTxt(body: string, url: string): LlmsTxtInfo {
  const lines = body.split(/\r?\n/);
  const title = lines.find((l) => /^#\s+\S/.test(l))?.replace(/^#\s+/, '').trim() ?? null;
  const summary = lines.find((l) => /^>\s*\S/.test(l))?.replace(/^>\s*/, '').trim() ?? null;
  const sections = lines.filter((l) => /^##\s+\S/.test(l)).map((l) => l.replace(/^##\s+/, '').trim()).slice(0, 20);
  const linkCount = (body.match(/\]\(https?:\/\/[^)\s]+\)/g) ?? []).length;
  return { present: true, url, title, summary: summary?.slice(0, 300) ?? null, sections, linkCount };
}

/* --------------------------------------------------------------- pricing */

export interface PriceAmount {
  amount: number;
  currency: string;
  raw: string;
}
export type SalesMotion = 'self_serve' | 'sales_led' | 'hybrid' | 'unknown';
export interface PricingInfo {
  analyzed: boolean;
  contentThin: boolean;
  prices: PriceAmount[];
  currencies: string[];
  lowestPaidAmount: number | null;
  highestAmount: number | null;
  hasFreeTier: boolean;
  tiers: string[];
  freeTrial: boolean;
  salesMotion: SalesMotion;
  publicPrices: boolean;
}

const CURRENCY_SYMBOL: Record<string, string> = { $: 'USD', 'US$': 'USD', '€': 'EUR', '£': 'GBP', '₫': 'VND' };
const PRICE_PREFIX = /(US\$|USD|EUR|GBP|CAD|AUD|VND|[$€£₫])\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g;
const PRICE_SUFFIX = /(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s?(USD|EUR|GBP|VND)\b/g;
const TIER_WORDS = [
  'Free', 'Hobby', 'Starter', 'Basic', 'Personal', 'Developer', 'Pro', 'Plus', 'Team', 'Teams',
  'Business', 'Growth', 'Scale', 'Premium', 'Standard', 'Enterprise', 'Custom',
];

export function analyzePricing(html: string): PricingInfo {
  const text = htmlToText(html);
  const prices: PriceAmount[] = [];
  const seen = new Set<string>();
  const push = (amountStr: string, cur: string, raw: string) => {
    const amount = Number(amountStr.replace(/,/g, ''));
    if (!Number.isFinite(amount)) return;
    const currency = CURRENCY_SYMBOL[cur] ?? cur;
    const key = `${currency}:${amount}`;
    if (seen.has(key) || prices.length >= 25) return;
    seen.add(key);
    prices.push({ amount, currency, raw: raw.trim() });
  };
  for (const m of text.matchAll(PRICE_PREFIX)) push(m[2], m[1], m[0]);
  for (const m of text.matchAll(PRICE_SUFFIX)) push(m[1], m[2], m[0]);

  const tiers: string[] = [];
  for (const w of TIER_WORDS) {
    if (new RegExp(`\\b(?:${w}|${w.toUpperCase()})\\b`).test(text)) tiers.push(w);
  }
  const paid = prices.filter((p) => p.amount > 0).map((p) => p.amount);
  const hasFreeTier =
    prices.some((p) => p.amount === 0) || /\b(?:Free|FREE)\b(?:\s+(?:plan|tier|forever))/.test(text) || /\bfree forever\b/i.test(text);
  const freeTrial = /free trial|try (?:it )?(?:for )?free|start (?:your |a )?free|\b\d{1,2}[- ]day (?:free )?trial|no credit card (?:required|needed)/i.test(text);
  const selfServe = /sign up|get started|start (?:for )?free|buy now|checkout|subscribe|start (?:a |your )?trial|add to cart/i.test(text);
  const salesLed = /contact (?:sales|us)|talk to (?:sales|an? (?:expert|specialist))|book a demo|request (?:a )?demo|get a quote|custom pricing|speak (?:to|with) sales/i.test(text);
  const salesMotion: SalesMotion = selfServe && salesLed ? 'hybrid' : selfServe ? 'self_serve' : salesLed ? 'sales_led' : 'unknown';
  return {
    analyzed: true,
    contentThin: text.length < 200,
    prices,
    currencies: [...new Set(prices.map((p) => p.currency))],
    lowestPaidAmount: paid.length ? Math.min(...paid) : null,
    highestAmount: prices.length ? Math.max(...prices.map((p) => p.amount)) : null,
    hasFreeTier,
    tiers,
    freeTrial,
    salesMotion,
    publicPrices: paid.length > 0,
  };
}

const EMPTY_PRICING: PricingInfo = {
  analyzed: false, contentThin: false, prices: [], currencies: [], lowestPaidAmount: null, highestAmount: null,
  hasFreeTier: false, tiers: [], freeTrial: false, salesMotion: 'unknown', publicPrices: false,
};

/* ----------------------------------------------------- trust / docs links */

export interface TrustSignals {
  soc2: boolean;
  iso27001: boolean;
  hipaa: boolean;
  gdpr: boolean;
  evidence: Partial<Record<'soc2' | 'iso27001' | 'hipaa' | 'gdpr', string>>;
  statusPageUrls: string[];
  openApiUrls: string[];
  docsUrls: string[];
}

const TRUST_PATTERNS: Array<['soc2' | 'iso27001' | 'hipaa' | 'gdpr', RegExp]> = [
  ['soc2', /\bSOC[\s-]?2\b/i],
  ['iso27001', /\bISO[\s/-]*(?:IEC[\s-]*)?27001\b/i],
  ['hipaa', /\bHIPAA\b/i],
  ['gdpr', /\bGDPR\b/i],
];

export function extractLinks(raw: string, baseUrl: string): string[] {
  const out = new Set<string>();
  const add = (u: string) => {
    try {
      const abs = new URL(u.replace(/&amp;/g, '&'), baseUrl);
      if ((abs.protocol === 'http:' || abs.protocol === 'https:') && validatePublicUrl(abs.href).ok) {
        abs.hash = '';
        out.add(abs.href);
      }
    } catch {
      /* ignore malformed */
    }
  };
  for (const m of raw.matchAll(/href\s*=\s*["']([^"'#\s][^"'\s]*)["']/gi)) add(m[1]);
  for (const m of raw.matchAll(/\]\(([^)\s]+)\)/g)) add(m[1]);
  for (const m of raw.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) add(m[0]);
  return [...out].slice(0, 400);
}

function isStatusUrl(u: URL): boolean {
  return (
    /^status\./.test(u.hostname) ||
    /(?:statuspage\.io|instatus\.com|betteruptime\.com|betterstack\.com|uptime\.com)$/.test(u.hostname) ||
    u.pathname === '/status' || u.pathname.startsWith('/status/')
  );
}
function isOpenApiUrl(u: URL): boolean {
  return /openapi|swagger/i.test(u.pathname);
}
function isDocsUrl(u: URL): boolean {
  return /^(docs|developer|developers)\./.test(u.hostname) || /^\/(docs|developers|api-reference|reference)(\/|$)/.test(u.pathname);
}

export function analyzeTrust(textBlob: string, links: string[]): TrustSignals {
  const sig: TrustSignals = {
    soc2: false, iso27001: false, hipaa: false, gdpr: false, evidence: {}, statusPageUrls: [], openApiUrls: [], docsUrls: [],
  };
  for (const [key, re] of TRUST_PATTERNS) {
    const m = re.exec(textBlob);
    if (m) {
      sig[key] = true;
      sig.evidence[key] = textBlob.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).replace(/\s+/g, ' ').trim();
    }
  }
  const cap = (arr: string[], u: string) => {
    if (arr.length < 5 && !arr.includes(u)) arr.push(u);
  };
  for (const l of links) {
    let u: URL;
    try {
      u = new URL(l);
    } catch {
      continue;
    }
    if (isStatusUrl(u)) cap(sig.statusPageUrls, l);
    if (isOpenApiUrl(u)) cap(sig.openApiUrls, l);
    if (isDocsUrl(u)) cap(sig.docsUrls, l);
  }
  return sig;
}

/* ------------------------------------------------------------- the report */

export interface ReadinessScore {
  score: number;
  breakdown: Record<string, number>;
}

export interface CompanyEnrichment {
  domain: string;
  baseUrl: string;
  fetchedAt: string;
  reachable: boolean;
  documents: Record<'home' | 'llmsTxt' | 'robotsTxt' | 'pricing', DocStatus>;
  llmsTxt: LlmsTxtInfo;
  aiCrawlers: Record<AiCrawler, CrawlerStatus>;
  pricing: PricingInfo;
  trust: TrustSignals;
  readiness: ReadinessScore;
  notes: string[];
}

export function scoreReadiness(e: Pick<CompanyEnrichment, 'llmsTxt' | 'aiCrawlers' | 'pricing' | 'trust'>): ReadinessScore {
  const b: Record<string, number> = {};
  b.llmsTxt = e.llmsTxt.present ? 25 : 0;
  const open = AI_CRAWLERS.filter((c) => ['allowed', 'allowed_by_default'].includes(e.aiCrawlers[c].policy)).length;
  const partial = AI_CRAWLERS.filter((c) => e.aiCrawlers[c].policy === 'partially_restricted').length;
  b.aiCrawlerAccess = Math.round((open * 20) / 3 + (partial * 10) / 3);
  b.publicPricing = e.pricing.publicPrices ? 20 : 0;
  b.selfServe = (e.pricing.salesMotion === 'self_serve' || e.pricing.salesMotion === 'hybrid' ? 5 : 0) + (e.pricing.freeTrial || e.pricing.hasFreeTier ? 5 : 0);
  b.trust = (e.trust.soc2 ? 5 : 0) + (e.trust.iso27001 ? 3 : 0) + (e.trust.gdpr ? 2 : 0) + (e.trust.hipaa ? 1 : 0) + (e.trust.statusPageUrls.length ? 2 : 0);
  b.docs = (e.trust.openApiUrls.length ? 6 : 0) + (e.trust.docsUrls.length ? 4 : 0);
  const score = Math.min(100, Object.values(b).reduce((a, n) => a + n, 0));
  return { score, breakdown: b };
}

export const DOMAIN_DEADLINE_MS = 20_000;
const DEADLINE_GRACE_MS = 1_500;

export class DomainDeadlineError extends Error {
  constructor(ms: number) {
    super(`domain deadline exceeded (${ms}ms)`);
    this.name = 'DomainDeadlineError';
  }
}

export interface ExtractorDeps {
  fetcher?: Fetcher;
  fetchOptions?: SafeFetchOptions;
  now?: () => Date;
  /** Total wall-clock budget for ALL fetches of one domain (default 20 s). */
  domainDeadlineMs?: number;
}

export interface NormalizedDomain {
  domain: string;
  baseUrl: string;
}

/** Accepts "example.com", "https://example.com/path"; rejects anything non-public. */
export function normalizeDomain(input: string): NormalizedDomain {
  const t = String(input ?? '').trim();
  const withScheme = t.includes('://') ? t : `https://${t}`;
  const check = validatePublicUrl(withScheme);
  if (!check.ok) throw new SsrfError(check.reason, check.detail);
  const host = check.url.hostname.replace(/\.$/, '');
  return { domain: host, baseUrl: `https://${host}` };
}

/**
 * Enriches one domain under a hard total deadline (default 20 s) shared by
 * robots.txt, /, /pricing and /llms.txt, so a tarpit can never burn unbilled compute.
 */
export async function enrichB2bDomain(input: string, deps: ExtractorDeps = {}): Promise<CompanyEnrichment> {
  const budget = deps.domainDeadlineMs ?? DOMAIN_DEADLINE_MS;
  const deadlineAt = Date.now() + budget;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const backstop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DomainDeadlineError(budget)), budget + DEADLINE_GRACE_MS);
  });
  try {
    return await Promise.race([enrichInner(input, deps, deadlineAt), backstop]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function enrichInner(input: string, deps: ExtractorDeps, deadlineAt: number): Promise<CompanyEnrichment> {
  const { domain, baseUrl } = normalizeDomain(input);
  const fetcher: Fetcher = deps.fetcher ?? ((u) => safeFetch(u, { ...deps.fetchOptions, deadlineAt }));
  const now = deps.now ?? (() => new Date());
  const notes: string[] = [];

  // 1. robots.txt first: we honor it for our own page fetches.
  const robotsRes = await fetcher(`${baseUrl}/robots.txt`);
  const robotsDoc = classifyDoc('/robots.txt', robotsRes);
  const robotsOkText =
    robotsDoc.state === 'ok' && !looksLikeHtml(robotsRes.body, robotsRes.contentType) ? robotsRes.body : null;
  if (robotsDoc.state === 'ok' && robotsOkText === null) {
    robotsDoc.state = 'missing';
    robotsDoc.note = 'HTTP 200 but HTML (soft-404); treated as no robots.txt';
  }
  const groups = robotsOkText === null ? [] : parseRobots(robotsOkText);
  const aiCrawlers = analyzeAiCrawlers(robotsOkText);
  if (robotsDoc.state === 'blocked') notes.push('robots.txt returned an access refusal; AI crawler policy is unknown.');

  const skip = (path: string): DocStatus => ({
    path, state: 'skipped_robots', httpStatus: null, finalUrl: null, bytes: 0, truncated: false,
    note: 'robots.txt disallows our user-agent for this path; not fetched',
  });
  const wantHome = robotsAllows(groups, OUR_ROBOTS_TOKEN, '/');
  const wantPricing = robotsAllows(groups, OUR_ROBOTS_TOKEN, '/pricing');

  // 2. remaining documents in parallel (max 3 requests).
  const [llmsRes, homeRes, pricingRes] = await Promise.all([
    fetcher(`${baseUrl}/llms.txt`),
    wantHome ? fetcher(`${baseUrl}/`) : Promise.resolve(null),
    wantPricing ? fetcher(`${baseUrl}/pricing`) : Promise.resolve(null),
  ]);

  const llmsDoc = classifyDoc('/llms.txt', llmsRes);
  let llmsInfo: LlmsTxtInfo = { present: false, url: null, title: null, summary: null, sections: [], linkCount: 0 };
  if (llmsDoc.state === 'ok') {
    if (looksLikeHtml(llmsRes.body, llmsRes.contentType)) {
      llmsDoc.state = 'missing';
      llmsDoc.note = 'HTTP 200 but HTML (soft-404/SPA fallback); not a real llms.txt';
    } else llmsInfo = parseLlmsTxt(llmsRes.body, llmsRes.finalUrl);
  }

  const homeDoc = homeRes ? classifyDoc('/', homeRes) : skip('/');
  const pricingDoc = pricingRes ? classifyDoc('/pricing', pricingRes) : skip('/pricing');
  const pricing = pricingRes && pricingDoc.state === 'ok' ? analyzePricing(pricingRes.body) : { ...EMPTY_PRICING };
  if (pricingDoc.state === 'missing') notes.push('/pricing returned 404; pricing may live at another path (not guessed).');
  if (pricingDoc.state === 'blocked') notes.push('/pricing was refused (HTTP ' + pricingDoc.httpStatus + '); recorded as blocked, not bypassed.');
  if (pricing.analyzed && pricing.contentThin) notes.push('/pricing HTML has little text; prices may be rendered client-side (JS not executed).');

  const blobParts: string[] = [];
  const linkParts: string[] = [];
  if (homeRes && homeDoc.state === 'ok') {
    blobParts.push(htmlToText(homeRes.body));
    linkParts.push(...extractLinks(homeRes.body, homeRes.finalUrl));
  }
  if (pricingRes && pricingDoc.state === 'ok') {
    blobParts.push(htmlToText(pricingRes.body));
    linkParts.push(...extractLinks(pricingRes.body, pricingRes.finalUrl));
  }
  if (llmsInfo.present) {
    blobParts.push(llmsRes.body);
    linkParts.push(...extractLinks(llmsRes.body, llmsRes.finalUrl));
  }
  const trust = analyzeTrust(blobParts.join(' \n '), [...new Set(linkParts)]);

  const documents = { home: homeDoc, llmsTxt: llmsDoc, robotsTxt: robotsDoc, pricing: pricingDoc };
  const reachable = Object.values(documents).some((d) => d.state === 'ok');
  if (!reachable) notes.push('No document could be fetched; this lookup is not billable.');
  const partial = { llmsTxt: llmsInfo, aiCrawlers, pricing, trust };
  return {
    domain,
    baseUrl,
    fetchedAt: now().toISOString(),
    reachable,
    documents,
    ...partial,
    readiness: scoreReadiness(partial),
    notes,
  };
}

export { DEFAULT_USER_AGENT };
