/**
 * One billable unit of work, shared by the MCP server and the batch runner:
 *   SSRF-validate -> reserve budget -> enrich (20 s total deadline) -> bill only if
 *   useful data came back AND the platform confirmed the charge.
 */
import { DomainDeadlineError, enrichB2bDomain, normalizeDomain, type CompanyEnrichment, type ExtractorDeps } from './extractor';
import { PpeLedger } from './ppeBilling';
import { SsrfError } from './ssrfGuard';

export type OutcomeStatus =
  | 'enriched'
  | 'not_billed_unreachable'
  | 'rejected_ssrf'
  | 'budget_exceeded'
  | 'billing_limit_reached'
  | 'skipped_circuit_breaker'
  | 'error';

export interface DomainOutcome {
  input: string;
  status: OutcomeStatus;
  billed: boolean;
  chargedUsd: number;
  message?: string;
  enrichment?: CompanyEnrichment;
}

/** Outcomes that cost us fetch time but earned nothing (feeds the circuit breaker). */
export function isUnbilledCost(o: DomainOutcome): boolean {
  return o.status === 'not_billed_unreachable' || (o.status === 'error' && !o.billed);
}

export async function processDomain(input: string, ledger: PpeLedger, deps: ExtractorDeps = {}): Promise<DomainOutcome> {
  try {
    normalizeDomain(input); // SSRF/URL check BEFORE anything is reserved or fetched
  } catch (e) {
    const msg = e instanceof SsrfError ? e.message : (e as Error).message;
    return { input, status: 'rejected_ssrf', billed: false, chargedUsd: 0, message: msg };
  }
  const reservation = ledger.reserve('company-enriched', 1);
  if (!reservation) {
    return {
      input, status: 'budget_exceeded', billed: false, chargedUsd: 0,
      message: ledger.unbounded
        ? 'platform charge limit reached; no fetch performed'
        : `maxChargeUsd budget ($${ledger.maxChargeUsd}) reached; no fetch performed`,
    };
  }
  let enrichment: CompanyEnrichment;
  try {
    enrichment = await enrichB2bDomain(input, deps);
  } catch (e) {
    ledger.release(reservation);
    ledger.recordCompute(ledger.computeUsdPerCompany);
    const message = e instanceof SsrfError || e instanceof DomainDeadlineError ? e.message : (e as Error).message;
    return { input, status: e instanceof SsrfError ? 'rejected_ssrf' : 'error', billed: false, chargedUsd: 0, message };
  }
  ledger.recordCompute(ledger.computeUsdPerCompany);
  if (!enrichment.reachable) {
    ledger.release(reservation);
    return { input, status: 'not_billed_unreachable', billed: false, chargedUsd: 0, enrichment, message: 'no document fetched; not billed' };
  }
  const outcome = await ledger.commit(reservation, enrichment.domain);
  if (!outcome.charged) {
    // Never leak free results: if the platform did not confirm the charge, withhold the enrichment.
    return {
      input,
      status: outcome.reason === 'limit_reached' ? 'billing_limit_reached' : 'error',
      billed: false,
      chargedUsd: 0,
      message: `billing not confirmed (${outcome.reason}${outcome.message ? `: ${outcome.message}` : ''}); result withheld`,
    };
  }
  return { input, status: 'enriched', billed: true, chargedUsd: outcome.usd, enrichment };
}
