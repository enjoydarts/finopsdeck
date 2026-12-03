import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubAccountIdPattern, githubPersonalSummarySource, githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { historyDate } from './history.ts';
import type { CollectionJob } from './collector.ts';

export const githubPersonalMeteredMetric = 'github.daily_metered_cost';
export const githubPersonalAbsenceVersion = 'github/personal-absence';
export const githubPersonalConflictVersion = 'github/personal-conflict';
export const githubPersonalMarkerCompletenessTie = `excluded.mapping_version='${githubPersonalAbsenceVersion}'
  AND excluded.observed_at=cost_records.observed_at AND excluded.completeness='partial' AND cost_records.completeness='unknown'`;

export function githubPersonalMarkerKey(alias:'absent'|'missing',conflict = false) {
  return `json_array('${githubPersonalAbsenceVersion}',${alias}.billing_account_key,${alias}.charge_period_start
    ${conflict ? ", '"+githubPersonalConflictVersion+"'" : ''})`;
}

// SQLite's JSON lexer checks the decimal grammar. Exponents, leading or
// trailing zero variants and characters outside decimal notation are excluded.
export function canonicalGitHubLedgerAmount(alias:string,column:'reported_cost'|'value'='reported_cost') {
  const amount = alias+'.'+column;
  return `typeof(${amount})='text' AND length(CAST(${amount} AS BLOB)) BETWEEN 1 AND 228
    AND instr(${amount},char(0))=0 AND ${amount} NOT GLOB '*[^0-9.-]*' AND json_valid(${amount})
    AND ${amount}<>'-0' AND ${amount} NOT LIKE '%.%0'`;
}

export const validGitHubCostAmount = (value: unknown): value is string => typeof value === 'string' && value.length <= 228 &&
  value !== '-0' && /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(value);

export function githubPersonalAbsence(alias: 'absent' | 'missing') {
  return `${alias}.mapping_version = '${githubPersonalAbsenceVersion}' AND ${alias}.metric_id = '${githubPersonalMeteredMetric}'
    AND ${alias}.scope = 'account' AND ${alias}.grain = 'daily' AND ${alias}.source_type = 'provider_api'
    AND ${alias}.source_ref = '${githubPersonalSummaryUrl}' AND ${alias}.billing_currency = 'USD'
    AND ${alias}.reported_cost IS NULL AND ${alias}.billed_cost IS NULL`;
}

/** Observations preserve source history. Active financial readers exclude superseded personal charge days. */
export function activeGitHubPersonalDay(alias = 'm') {
  return `(${alias}.metric_id <> '${githubPersonalMeteredMetric}' OR ${alias}.coverage <> 'account'
    OR ${alias}.resource_id NOT LIKE 'user/%' OR ${alias}.source <> 'api' OR ${alias}.currency <> 'USD' OR NOT EXISTS (
    SELECT 1 FROM cost_records absent WHERE ${githubPersonalAbsence('absent')}
      AND absent.resource_id = ${alias}.resource_id AND absent.charge_period_start = ${alias}.period_start
      AND absent.charge_period_end = ${alias}.period_end AND absent.observed_at >= ${alias}.observed_at))`;
}

export function activeGitHubPersonalLedgerDay(asOf?: '?') {
  return `(m.metric_id <> '${githubPersonalMeteredMetric}' OR m.source_ref <> '${githubPersonalSummaryUrl}' OR NOT EXISTS (
    SELECT 1 FROM cost_records absent WHERE ${githubPersonalAbsence('absent')}
      AND absent.billing_account_key = m.billing_account_key AND absent.charge_period_start = m.charge_period_start
      AND absent.charge_period_end = m.charge_period_end AND absent.observed_at >= m.observed_at
      ${asOf ? 'AND absent.observed_at <= ?' : ''}))`;
}

export async function githubPersonalCoverageWrites(db: D1Database, job: CollectionJob, page: CollectionPage, records: readonly CostRecord[]) {
  const window = page.completedDailyCostWindow;
  const receipt = window?.accountReceipt;
  if (!window || !receipt ||
      !historyDate(window.start) || !historyDate(window.end) || Date.parse(window.end)-Date.parse(window.start) !== 86_400_000 ||
      (job.historyDate !== undefined && job.historyDate !== window.start) ||
      !receipt.billingAccountId.startsWith('user/') || !githubAccountIdPattern.test(receipt.billingAccountId.slice(5))) return [];
  const {observedAt,billingAccountId,completeness} = receipt;
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed) || new Date(observed).toISOString() !== observedAt || observed < Date.parse(window.end)) return [];
  const outcome = page.sources?.find(({id}) => id === githubPersonalSummarySource);
  const complete = completeness === 'complete';
  const available = outcome?.status === 'available';
  const missing = outcome?.status === 'no_data';
  if (!(complete && available || completeness === 'partial' && (missing || available) ||
      completeness === 'unknown' && missing)) return [];

  const start = window.start+'T00:00:00.000Z';
  const end = window.end+'T00:00:00.000Z';
  const payerKey = await accountKey('github',billingAccountId);
  const keyParts = [githubPersonalAbsenceVersion,payerKey,start];
  let contradiction = '';
  let conflictArgs: string[] = [];
  if (complete) {
    const moneyKey = JSON.stringify([githubPersonalMeteredMetric,billingAccountId,'USD',start,end]);
    const record = records.find(r => r.connectionId === job.connectionId && r.sourceRecordKey === moneyKey);
    if (!record || record.billingAccountKey !== payerKey || record.sourceRef !== githubPersonalSummaryUrl ||
        record.mappingVersion !== 'github/1' || record.scope !== 'account' || record.grain !== 'daily' ||
        record.sourceType !== 'provider_api' || record.completeness !== 'complete' || record.sourceRevision !== null ||
        record.observedAt !== observedAt || record.reportedCost === null || record.billedCost !== null) return [];
    keyParts.push(githubPersonalConflictVersion);
    // The ledger upsert has already kept the first amount at this exact receipt time.
    // Compare canonical decimal text to preserve differences beyond SQLite's numeric precision.
    contradiction = `AND EXISTS (SELECT 1 FROM cost_records m WHERE m.connection_id=c.id
      AND m.source_record_key=? AND m.billing_account_key=? AND m.observed_at=? AND m.reported_cost<>?
      AND m.charge_period_start=? AND m.charge_period_end=? AND m.source_ref=?
      AND m.metric_id='${githubPersonalMeteredMetric}' AND m.billing_currency='USD' AND m.mapping_version='github/1'
      AND m.scope='account' AND m.grain='daily' AND m.source_type='provider_api' AND m.completeness='complete'
      AND m.resource_id IS NULL AND m.source_revision IS NULL AND m.billed_cost IS NULL
      AND ${canonicalGitHubLedgerAmount('m')})`;
    conflictArgs = [moneyKey,payerKey,observedAt,record.reportedCost,start,end,githubPersonalSummaryUrl];
  }
  const sourceKey = JSON.stringify(keyParts);
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';

  return [db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT c.id,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account',?,? FROM connections c
    WHERE c.id = ? AND c.provider_id = 'github' AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused' ${historyGuard} ${contradiction}
    ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at = excluded.observed_at,completeness = excluded.completeness
      WHERE excluded.observed_at > cost_records.observed_at OR (${githubPersonalMarkerCompletenessTie})`)
    .bind(sourceKey,githubPersonalAbsenceVersion,githubPersonalSummaryUrl,payerKey,start,end,billingAccountId,githubPersonalMeteredMetric,
      complete ? 'unknown' : completeness,observedAt,job.connectionId,job.generation,job.leaseToken,
      ...(job.historyDate ? [job.historyDate] : []),...conflictArgs)];
}
