import { digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { loadMoonshotBudgetEvidence, moonshotBudgetProofCtes, moonshotBudgetProofCurrent } from './moonshot-budget-evidence.ts';
import { activeGitHubPersonalDay, githubPersonalAbsence, githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { activeGitHubCostDay } from './github-organization-cost-coverage.ts';
import { githubOrganizationSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import { activeOpenRouterObservation } from './openrouter-activity-evidence.ts';
import { cloudflareBudgetProofCurrent, isCloudflareBudgetMetric, loadCloudflareBudgetEvidence } from './cloudflare-budget-evidence.ts';
import { vercelBilledMetric } from './vercel-billing-coverage.ts';
import { loadVercelBudgetEvidence, vercelBudgetProofCtes, vercelBudgetProofCurrent } from './vercel-budget-evidence.ts';
import { budgetDailyLedgerAmount, githubOrganizationBudgetDailyAmount, githubOrganizationSkuBudgetDailyAmount,
  usesBudgetDailyLedger } from './budget-daily-evidence.ts';
import { githubOrganizationBudgetTargets, githubOrganizationProposedBudgetRules,
  type GitHubOrganizationBudgetScope } from './github-organization-budget.ts';
import { addDecimal, multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { providerCatalog } from '../../../../../packages/providers/src/catalog.ts';
import type { CostRecord, ProviderObservation } from '../../../../../packages/plugin-sdk/src/index.ts';
import type { CollectionJob } from './collector.ts';

const dayMilliseconds = 86_400_000;
const currencies = new Set(Intl.supportedValuesOf('currency'));
const realProviders = new Set(providerCatalog.filter((provider) => !provider.synthetic).map((provider) => provider.id));
const quotaPairs: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  resend: [['daily_emails', 'daily_limit'], ['monthly_emails', 'monthly_limit']],
  elevenlabs: [['characters_used', 'character_limit']],
  mailersend: [['daily_requests_used', 'daily_request_limit']]
};
// Generic daily budget windows require UTC-midnight buckets. Vercel uses its own receipt evidence.
const actualCost = `kind = 'cost' AND source = 'api' AND quality = 'actual' AND completeness = 'complete' AND unit = 'money'
  AND metric_id NOT IN ('${vercelBilledMetric}','${moonshotDailyCharge}')`;
const activeBudgetCost = `((${actualCost}) AND (${activeGitHubCostDay()} AND ${activeOpenRouterObservation}))`;
const providerRevision = 'COALESCE(provider_updated_at, observed_at)';

interface QuotaSettings {
  revision: string;
  thresholds: number[];
  notify: number;
}

export async function quotaAlertSettings(db: D1Database): Promise<QuotaSettings> {
  const row = await db.prepare('SELECT revision, thresholds, notify FROM quota_alert_settings WHERE id = 1')
    .first<Omit<QuotaSettings, 'thresholds'> & { thresholds: string }>();
  if (!row) throw new Error('Missing quota alert settings');
  return { ...row, thresholds: JSON.parse(row.thresholds) as number[] };
}

export async function saveQuotaAlertSettings(
  db: D1Database, revision: string, input: string, notify: boolean
): Promise<'saved' | 'invalid' | 'changed'> {
  if (input.length > 80) return 'invalid';
  const fields = input.trim().split(/[,\s]+/);
  if (fields.length > 5 || fields.some((field) => !/^(?:[1-9][0-9]?|100)$/.test(field))) return 'invalid';
  const values = fields.map(Number).sort((a, b) => a - b);
  if (new Set(values).size !== values.length) return 'invalid';
  const { meta } = await db.prepare(`
    UPDATE quota_alert_settings SET thresholds = ?1, notify = ?2,
      revision = CASE WHEN thresholds <> ?1 OR notify <> ?2 THEN ?3 ELSE revision END
    WHERE id = 1 AND revision = ?4
  `).bind(JSON.stringify(values), Number(notify), crypto.randomUUID(), revision).run();
  return meta.changes ? 'saved' : 'changed';
}

interface BudgetTarget {
  payerToken?: string;
  connectionId: string;
  resourceId: string;
  metricId: string;
  currency: string;
}

interface BudgetRule extends BudgetTarget {
  coverage: string;
  measurement: 'daily' | 'monthly';
  threshold: string;
  notify: number;
  revision: string;
}

interface CostObservation {
  observedAt: string;
  providerUpdatedAt?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
}

interface BudgetWindow {
  measurement: BudgetRule['measurement'];
  start: string;
  end: string;
}

function budgetWindow(point: CostObservation): BudgetWindow | null {
  const { periodStart, periodEnd, observedAt, providerUpdatedAt } = point;
  if (!periodStart || !periodEnd) return null;
  const start = periodStart.slice(0, 7) + '-01T00:00:00.000Z';
  const nextMonth = new Date(start);
  if (!Number.isFinite(nextMonth.getTime())) return null;
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const end = nextMonth.toISOString();
  if (periodStart === start && periodEnd === end && providerUpdatedAt &&
    providerUpdatedAt >= start && providerUpdatedAt <= observedAt && observedAt >= start && observedAt < end) {
    return { measurement: 'monthly', start, end };
  }
  if (periodStart.endsWith('T00:00:00.000Z') && periodEnd === observedAt.slice(0, 10) + 'T00:00:00.000Z' &&
    Date.parse(periodEnd) - Date.parse(periodStart) === dayMilliseconds) {
    return { measurement: 'daily', start, end };
  }
  return null;
}

const budgetColumns = `connection_id AS connectionId, resource_id AS resourceId, metric_id AS metricId, currency`;
const ruleColumns = budgetColumns + ', coverage, measurement, threshold, notify, revision';
const costColumns = budgetColumns + `, coverage, observed_at AS observedAt, provider_updated_at AS providerUpdatedAt,
  period_start AS periodStart, period_end AS periodEnd`;

interface CurrentCost extends BudgetTarget, CostObservation {
  coverage: string;
}

interface LabeledConnection {
  connectionId: string;
  label: string;
  providerId: string;
}

export async function budgetRuleSettings(db: D1Database, now = new Date()) {
  const [costs, rules, cloudflare, vercel, moonshot] = await Promise.all([
    db.prepare(`
      SELECT costs.*, c.label, c.provider_id AS providerId
      FROM (SELECT ${costColumns} FROM metric_current m WHERE ${activeBudgetCost}) costs
      JOIN connections c ON c.id = costs.connectionId
      WHERE c.provider_id NOT IN ('cloudflare','vercel','moonshot')
      ORDER BY c.label, c.id, costs.metricId, costs.resourceId, costs.currency
    `).all<CurrentCost & LabeledConnection>(),
    db.prepare(`
      SELECT rules.*, c.label, c.provider_id AS providerId FROM (SELECT ${ruleColumns}, source_account_key AS sourceAccountKey FROM budget_rules) rules
      JOIN connections c ON c.id = rules.connectionId
      ORDER BY c.label, c.id, rules.metricId, rules.resourceId, rules.currency
    `).all<BudgetRule & LabeledConnection & { sourceAccountKey: string | null }>(),
    loadCloudflareBudgetEvidence(db, now),
    loadVercelBudgetEvidence(db, now),
    loadMoonshotBudgetEvidence(db, now)
  ]);
  type Setting = LabeledConnection & BudgetTarget & {
    coverage: string; measurement: BudgetRule['measurement']; available: boolean; rule: BudgetRule | null
  };
  const settings = new Map<string, Setting>();
  for (const row of costs.results) {
    const window = budgetWindow(row);
    if (!window || !realProviders.has(row.providerId) || !currencies.has(row.currency)) continue;
    settings.set(targetKey(row), {
      connectionId: row.connectionId, label: row.label, providerId: row.providerId,
      resourceId: row.resourceId, metricId: row.metricId, currency: row.currency,
      coverage: row.coverage, measurement: window.measurement, available: true, rule: null
    });
  }
  for (const { connectionId, label, targets } of cloudflare.values()) {
    for (const { metricId, currency } of targets) {
      if (!currencies.has(currency)) continue;
      const target = { connectionId, resourceId: 'account', metricId, currency };
      settings.set(targetKey(target), {
        ...target, label, providerId: 'cloudflare', coverage: 'account', measurement: 'daily', available: true, rule: null
      });
    }
  }
  for (const { connectionId, label, available, paused } of vercel.values()) {
    if (!available || paused) continue;
    const target = { connectionId, resourceId: 'account', metricId: vercelBilledMetric, currency: 'USD' };
    settings.set(targetKey(target), {
      ...target, label, providerId: 'vercel', coverage: 'account', measurement: 'daily', available: true, rule: null
    });
  }
  const candidates = [...moonshot.values()].filter(scope => scope.available && !scope.paused && scope.payer && scope.currency);
  const allowed = candidates.length ? await db.prepare(`
    SELECT j.value ->> '$[0]' AS connectionId FROM json_each(?1) j
    WHERE ${noOtherAlertPayer("j.value ->> '$[0]'", "j.value ->> '$[1]'")}
  `).bind(JSON.stringify(candidates.map(scope => [scope.connectionId,scope.payer]))).all<{connectionId:string}>() : null;
  const allowedIds = new Set(allowed?.results.map(row => row.connectionId));
  const moonshotRules = new Map(rules.results.filter(row => row.metricId === moonshotDailyCharge && row.resourceId === 'account')
    .map(row => [row.connectionId,row]));
  for (const {connectionId,label,payer,currency} of candidates) {
    const existing = moonshotRules.get(connectionId);
    if (!payer || !currency || !allowedIds.has(connectionId) ||
      (existing && (existing.sourceAccountKey !== payer || existing.currency !== currency))) continue;
    const target = {connectionId, resourceId:'account', metricId:moonshotDailyCharge, currency};
    settings.set(targetKey(target), {...target, label, providerId:'moonshot', coverage:'account', measurement:'daily',
      payerToken:await moonshotPayerToken(connectionId,payer), available:true, rule:null});
  }
  for (const row of rules.results) {
    const { connectionId, label, providerId, resourceId, metricId, currency, measurement, sourceAccountKey:_payer, ...stored } = row;
    const rule = { connectionId, resourceId, metricId, currency, measurement, ...stored };
    const target = settings.get(targetKey(row));
    settings.set(targetKey(row), {
      connectionId, label, providerId, resourceId, metricId, currency, coverage: row.coverage, measurement,
      ...(target?.payerToken ? {payerToken:target.payerToken} : {}),
      available: target?.measurement === measurement && target.coverage === row.coverage,
      rule
    });
  }
  return [...settings.values()];
}

function targetKey({ connectionId, resourceId, metricId, currency }: BudgetTarget) {
  return JSON.stringify([connectionId, resourceId, metricId, currency]);
}

export function parseBudgetTarget(input: unknown): BudgetTarget | null {
  if (typeof input !== 'string' || input.length > 1024) return null;
  try {
    const parts: unknown = JSON.parse(input);
    if (!Array.isArray(parts) || (parts.length !== 4 && parts.length !== 5) || !parts.every((part) => typeof part === 'string' && part.length > 0) ||
      !currencies.has(parts[3]) || (parts.length === 5 && (parts[2] !== moonshotDailyCharge || !isToken(parts[4])))) return null;
    return { connectionId: parts[0], resourceId: parts[1], metricId: parts[2], currency: parts[3],
      ...(parts.length === 5 ? {payerToken: parts[4]} : {}) };
  } catch {
    return null;
  }
}

function moonshotPayerToken(connectionId: string, payer: string) {
  return digestToken(JSON.stringify(['moonshot-budget-settings', connectionId, payer]));
}

function noOtherAlertPayer(connection: string, payer: string) {
  // Two index seeks avoid walking a long alert history belonging entirely to this payer.
  return `NOT EXISTS (SELECT 1 FROM threshold_alerts a WHERE a.connection_id = ${connection} AND a.source_account_key < ${payer})
    AND NOT EXISTS (SELECT 1 FROM threshold_alerts a WHERE a.connection_id = ${connection} AND a.source_account_key > ${payer})`;
}

async function saveMoonshotBudgetRule(
  db: D1Database, target: BudgetTarget, revision: string, threshold: string, notify: boolean, now?: Date
): Promise<'saved' | 'changed'> {
  if (target.resourceId !== 'account' || !target.payerToken || !['USD','CNY'].includes(target.currency)) return 'changed';
  const readAt = now ?? new Date();
  const scope = (await loadMoonshotBudgetEvidence(db,readAt,[target.connectionId])).get(target.connectionId);
  if (!scope?.available || scope.paused || !scope.payer || scope.currency !== target.currency ||
    await moonshotPayerToken(target.connectionId,scope.payer) !== target.payerToken) return 'changed';

  // The same statement checks the selected organization, all constituent receipts, and the next Shanghai cutoff.
  const writeTime = "COALESCE(?10,strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  const current = `EXISTS (SELECT 1 FROM connections WHERE id=?1 AND provider_id='moonshot' AND status<>'paused'
    AND ${writeTime}>=?8 AND ${writeTime}<?9 AND (${moonshotBudgetProofCurrent('?7')})
    AND ${noOtherAlertPayer('?1','?6')})`;
  const write = revision ? `UPDATE budget_rules SET threshold=?3, notify=?4,
    revision=CASE WHEN threshold<>?3 OR notify<>?4 THEN ?5 ELSE revision END
    WHERE connection_id=?1 AND resource_id='account' AND metric_id='${moonshotDailyCharge}' AND currency=?2
      AND coverage='account' AND measurement='daily' AND source_account_key=?6 AND revision=?11 AND ${current}`
    : `INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision,source_account_key)
      SELECT ?1,'account','${moonshotDailyCharge}',?2,'account','daily',?3,?4,?5,?6 WHERE ${current}
      ON CONFLICT DO NOTHING`;
  const {meta} = await db.prepare(`WITH ${moonshotBudgetProofCtes('?1','?7')} ${write}`)
    .bind(target.connectionId,target.currency,threshold,Number(notify),crypto.randomUUID(),scope.payer,
      scope.proof,readAt.toISOString(),scope.validUntil,now?.toISOString() ?? null,...(revision ? [revision] : [])).run();
  return meta.changes ? 'saved' : 'changed';
}

export async function saveBudgetRule(
  db: D1Database, target: BudgetTarget, revision: string, input: string, notify: boolean, now?: Date
): Promise<'saved' | 'invalid' | 'changed'> {
  if (input.length > 128 || !/^\d+(?:\.\d+)?$/.test(input) || input.trim() !== input ||
    !currencies.has(target.currency)) return 'invalid';
  const threshold = addDecimal(input, '0');
  if (threshold === '0') return 'invalid';

  const {connectionId, resourceId, metricId, currency} = target;
  if (metricId === moonshotDailyCharge) return saveMoonshotBudgetRule(db,target,revision,threshold,notify,now);
  const key = [connectionId, resourceId, metricId, currency];
  let coverage: string;
  let measurement: BudgetRule['measurement'];
  let evidence: string;
  let costStillCurrent: string;
  let periodGuard: [start: string, end: string, fixedNow: string | null] | [] = [];
  if (isCloudflareBudgetMetric(metricId)) {
    if (resourceId !== 'account') return 'changed';
    const scopes = await loadCloudflareBudgetEvidence(db, now ?? new Date(), [connectionId]);
    const available = scopes.get(connectionId)?.targets.find(candidate =>
      candidate.metricId === metricId && candidate.currency === currency);
    if (!available) return 'changed';
    coverage = 'account';
    measurement = 'daily';
    evidence = JSON.stringify(available.proof);
    costStillCurrent = cloudflareBudgetProofCurrent('?9', '?1', '?4');
  } else if (metricId === vercelBilledMetric) {
    if (resourceId !== 'account' || currency !== 'USD') return 'changed';
    const scopes = await loadVercelBudgetEvidence(db, now ?? new Date(), [connectionId]);
    const scope = scopes.get(connectionId);
    if (!scope?.available || scope.paused) return 'changed';
    coverage = 'account';
    measurement = 'daily';
    evidence = scope.proof;
    periodGuard = [scope.periodStart, scope.periodEnd, now?.toISOString() ?? null];
    // The prior month's closure must not use an edit based on that month's evidence after rollover.
    const writeTime = "COALESCE(?13,strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
    costStillCurrent = `EXISTS (
      WITH ${vercelBudgetProofCtes('?1', '?9')}
      SELECT 1 FROM connections WHERE id = ?1 AND provider_id = 'vercel' AND status <> 'paused'
        AND ${writeTime} >= ?11 AND ${writeTime} < ?12
        AND (${vercelBudgetProofCurrent('?9')})
    )`;
  } else {
    const cost = await db.prepare(`
      SELECT costs.*, c.provider_id AS providerId
      FROM (SELECT ${costColumns} FROM metric_current m WHERE ${activeBudgetCost}
        AND (connection_id = ? AND resource_id = ? AND metric_id = ? AND currency = ?)) costs
      JOIN connections c ON c.id = costs.connectionId WHERE c.provider_id NOT IN ('cloudflare','vercel','moonshot')
    `).bind(...key).first<CurrentCost & { providerId: string }>();
    const window = cost && budgetWindow(cost);
    if (!cost || !window || !realProviders.has(cost.providerId)) return 'changed';
    coverage = cost.coverage;
    measurement = window.measurement;
    evidence = cost.observedAt;
    costStillCurrent = `EXISTS (SELECT 1 FROM metric_current m WHERE ${activeBudgetCost}
      AND (connection_id = ?1 AND resource_id = ?2 AND metric_id = ?3 AND currency = ?4 AND observed_at = ?9 AND coverage = ?5))`;
  }
  const args = [...key, coverage, measurement, threshold, Number(notify), evidence, crypto.randomUUID(), ...periodGuard];
  if (!revision) {
    const { meta } = await db.prepare(`
      INSERT INTO budget_rules (connection_id, resource_id, metric_id, currency, coverage, measurement, threshold, notify, revision)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?10 WHERE (${costStillCurrent})
      ON CONFLICT DO NOTHING
    `).bind(...args).run();
    return meta.changes ? 'saved' : 'changed';
  }
  const { meta } = await db.prepare(`
    UPDATE budget_rules SET threshold = ?7, notify = ?8,
      revision = CASE WHEN threshold <> ?7 OR notify <> ?8 THEN ?10 ELSE revision END
    WHERE connection_id = ?1 AND resource_id = ?2 AND metric_id = ?3 AND currency = ?4
      AND coverage = ?5 AND measurement = ?6 AND revision = ?${args.length + 1} AND (${costStillCurrent})
  `).bind(...args, revision).run();
  return meta.changes ? 'saved' : 'changed';
}

export async function removeBudgetRule(db: D1Database, target: BudgetTarget, revision: string) {
  const { meta } = await db.prepare(`
    DELETE FROM budget_rules WHERE connection_id = ? AND resource_id = ? AND metric_id = ? AND currency = ? AND revision = ?
  `).bind(target.connectionId, target.resourceId, target.metricId, target.currency, revision).run();
  return Boolean(meta.changes);
}

interface ThresholdSample {
  kind: 'quota_threshold' | 'budget_threshold';
  measurement?: BudgetRule['measurement'];
  point: ProviderObservation;
  limitMetricId: string | null;
  amount: string;
  limit: string;
  revision: string;
  start: string | null;
  end: string;
  crossed: Array<{ id: string; threshold: string }>;
  recovered: string[];
  personalDayReceipts?: [string,string][];
  ledgerDays?: [start:string,end:string,amount:string][];
  organizationPayer?:string;
  organizationSku?:string;
}

function quotaSamples(providerId: string, points: readonly ProviderObservation[], settings: QuotaSettings): ThresholdSample[] {
  return (quotaPairs[providerId] ?? []).flatMap(([usedId, limitId]) => {
    const usage = points.filter((point) => point.metricId === providerId + '.' + usedId &&
      (point.kind === 'period_total' || point.kind === 'gauge') && point.unit !== 'money' && !point.currency);
    return usage.flatMap((point) => {
      const end = point.resetAt;
      if (!end || end <= point.observedAt || (point.periodStart && point.periodStart > point.observedAt)) return [];
      const limit = points.find((cap) => cap.metricId === providerId + '.' + limitId && cap.kind === 'limit' &&
        cap.resourceId === point.resourceId && cap.coverage === point.coverage && cap.unit === point.unit &&
        cap.currency === point.currency && cap.resetAt === end &&
        cap.periodStart === point.periodStart && cap.periodEnd === point.periodEnd && cap.value !== '0');
      if (!limit) return [];

      const scaled = multiplyDecimal(point.value, '100');
      const crossed = settings.thresholds.filter((threshold) =>
        !subtractDecimal(scaled, multiplyDecimal(limit.value, String(threshold))).startsWith('-'));
      const recovered = settings.thresholds.filter((threshold) => {
        const difference = subtractDecimal(scaled, multiplyDecimal(limit.value, String(Math.max(0, threshold - 5))));
        return difference === '0' || difference.startsWith('-');
      });
      return [{
        kind: 'quota_threshold' as const, point, limitMetricId: limit.metricId,
        amount: point.value, limit: limit.value, revision: settings.revision,
        start: point.periodEnd === end ? point.periodStart ?? null : null, end,
        crossed: crossed.map((threshold) => ({ id: crypto.randomUUID(), threshold: String(threshold) })),
        recovered: recovered.map(String)
      }];
    });
  });
}

async function monthToDateCost(db: D1Database, rule: BudgetRule, point: ProviderObservation, window: BudgetWindow,
  pendingCosts: readonly CostRecord[], organizationScope?:GitHubOrganizationBudgetScope) {
  const { periodStart, periodEnd, providerUpdatedAt, observedAt } = point;
  if (!periodStart || !periodEnd) return null;
  const key = [rule.connectionId, rule.resourceId, rule.metricId, rule.currency, rule.coverage];
  if (providerUpdatedAt) {
    const newest = await db.prepare(`
      SELECT ${providerRevision} AS updatedAt FROM observations
      WHERE connection_id = ? AND resource_id = ? AND metric_id = ? AND currency = ? AND coverage = ?
        AND period_start = ? AND period_end = ? AND observed_at < ? AND ${actualCost}
      ORDER BY ${providerRevision} DESC, observed_at DESC LIMIT 1
    `).bind(...key, periodStart, periodEnd, observedAt).first<{ updatedAt: string }>();
    if (newest && newest.updatedAt > providerUpdatedAt) return null;
  }
  const organization = rule.metricId === githubPersonalMeteredMetric && rule.resourceId.startsWith('organization-id/') &&
    rule.coverage === 'account' && rule.currency === 'USD';
  const organizationSku = organizationScope && rule.metricId === 'github.daily_net_cost' && rule.coverage === 'resource' &&
    rule.currency === 'USD' && rule.resourceId.startsWith(organizationScope.resource+'/') ? rule.resourceId : undefined;
  const sourceKey = JSON.stringify([rule.metricId,rule.resourceId,rule.currency,periodStart,periodEnd]);
  const organizationPayer = organizationSku ? organizationScope?.payer : organization ? pendingCosts.find(cost=>cost.connectionId===rule.connectionId &&
    cost.sourceRecordKey===sourceKey && cost.sourceRef===githubOrganizationSummaryUrl && cost.observedAt===observedAt &&
    cost.scope==='account' && cost.reportedCost===point.value)?.billingAccountKey : null;
  if (organization && !organizationPayer) return null;
  const ledger = window.measurement === 'daily' && (Boolean(organizationPayer) ||
    (usesBudgetDailyLedger(rule.metricId) && rule.resourceId === 'account' && rule.coverage === 'account'));
  const payer = organizationPayer ? {organizationPayer,...(organizationSku ? {organizationSku} : {})} : {};
  const ledgerDays: NonNullable<ThresholdSample['ledgerDays']> = [];
  if (ledger) ledgerDays.push([periodStart,periodEnd,addDecimal(point.value,'0')]);
  if (window.measurement === 'monthly' || periodStart === window.start) {
    return {amount:point.value,...(ledger ? {ledgerDays,...payer} : {})};
  }
  const personal = point.metricId === githubPersonalMeteredMetric && point.resourceId.startsWith('user/') &&
    point.coverage === 'account' && point.currency === 'USD';

  // Seek one indexed revision per completed bucket. A missing day or a missing currency keeps the monthly amount unknown.
  const days = (Date.parse(periodStart) - Date.parse(window.start)) / dayMilliseconds;
  const day = {
    metricId:'?3',connectionId:'?1',currency:'?4',start:'days.start',end:'days.end',asOf:'?8'
  };
  const amountAtDay = organizationSku ? githubOrganizationSkuBudgetDailyAmount(day,'?9','?2')
    : organizationPayer ? githubOrganizationBudgetDailyAmount(day,'?9')
    : ledger ? budgetDailyLedgerAmount(day) : `(SELECT ${personal ? "json_array(m.value,m.observed_at)" : "m.value"} FROM observations m
    WHERE m.connection_id = ?1 AND m.resource_id = ?2 AND m.metric_id = ?3 AND m.currency = ?4 AND m.coverage = ?5
      AND m.period_start = days.start AND m.period_end = days.end AND m.observed_at >= days.end AND m.observed_at < ?8
      AND ${actualCost} ${personal ? 'AND ' + activeGitHubPersonalDay() : ''} AND ${activeOpenRouterObservation}
    ORDER BY ${providerRevision} DESC, m.observed_at DESC LIMIT 1)`;
  const { results } = await db.prepare(`
    WITH RECURSIVE days(start, end) AS (
      SELECT ?6, strftime('%Y-%m-%dT%H:%M:%fZ', ?6, '+1 day')
      UNION ALL SELECT end, strftime('%Y-%m-%dT%H:%M:%fZ', end, '+1 day') FROM days WHERE end < ?7
    )
    SELECT days.start,days.end,${amountAtDay} AS amount FROM days
  `).bind(...key, window.start, periodStart, observedAt,...(organizationPayer ? [organizationPayer] : []))
    .all<{ start:string; end:string; amount:string|null }>();
  if (results.length !== days) return null;
  const pending = ledger && !organizationSku ? Map.groupBy(pendingCosts.filter(cost => cost.connectionId === rule.connectionId &&
    cost.metricId === rule.metricId && cost.scope === 'account' && cost.resourceId === null &&
    cost.observedAt === observedAt && cost.chargePeriodStart !== null), cost => cost.chargePeriodStart!) : null;
  let total = point.value;
  // Recheck these receipts in the alert write transaction if a peer withdraws a day during calculation.
  const personalDayReceipts: [string,string][] = [];
  for (const {start,end,amount: saved} of results) {
    // A single provider response can revise several closed dates before any of them are committed.
    const incoming = pending?.get(start);
    const revised = incoming?.[0];
    const amount = incoming
      ? incoming.length === 1 && revised?.billingCurrency === rule.currency && revised.chargePeriodEnd === end
        ? revised.reportedCost : null
      : saved;
    if (amount === null) return null;
    if (personal) {
      const [value,receipt] = JSON.parse(amount) as [string,string];
      total = addDecimal(total,value);
      personalDayReceipts.push([start,receipt]);
    } else {
      total = addDecimal(total,amount);
      if (ledger) ledgerDays.push([start,end,amount]);
    }
  }
  return {amount:total,...(personal ? {personalDayReceipts} : {}),...(ledger ? {ledgerDays,...payer} : {})};
}

async function budgetSamples(db: D1Database, job: CollectionJob, points: readonly ProviderObservation[],
  pendingCosts: readonly CostRecord[], organizationScope?:GitHubOrganizationBudgetScope): Promise<ThresholdSample[]> {
  const costs = points.filter((point): point is ProviderObservation & { currency: string } =>
    point.kind === 'cost' && point.unit === 'money' && point.metricId !== vercelBilledMetric && point.metricId !== moonshotDailyCharge &&
    typeof point.currency === 'string' && currencies.has(point.currency));
  if (!costs.length) return [];
  const aliasPlan = organizationScope && costs.some(point => point.resourceId === organizationScope.resource ||
    point.resourceId.startsWith(organizationScope.resource+'/')) ? githubOrganizationBudgetTargets(job,organizationScope) : null;
  // Match the canonical candidate in this first batch. The alert mutation still checks the
  // actual stored rule's revision after the rename transfer is committed in the batch.
  const query = aliasPlan ? db.prepare(`${aliasPlan.targets}, proposed AS MATERIALIZED (${githubOrganizationProposedBudgetRules})
    SELECT ${ruleColumns} FROM budget_rules WHERE connection_id=?1
    UNION ALL SELECT ${ruleColumns} FROM proposed p WHERE NOT EXISTS (SELECT 1 FROM budget_rules r
      WHERE r.connection_id=p.connection_id AND r.resource_id=p.resource_id AND r.metric_id=p.metric_id AND r.currency=p.currency)`)
    .bind(...aliasPlan.args) : db.prepare(`SELECT ${ruleColumns} FROM budget_rules WHERE connection_id = ?`).bind(job.connectionId);
  const { results } = await query.all<BudgetRule>();
  const rules = new Map(results.map((rule) => [targetKey(rule), rule]));
  const samples = await Promise.all(costs.map(async (point): Promise<ThresholdSample | null> => {
    const rule = rules.get(targetKey({ ...point, connectionId: job.connectionId }));
    const window = budgetWindow(point);
    if (!rule || !window || window.measurement !== rule.measurement || point.coverage !== rule.coverage) return null;
    const assessment = await monthToDateCost(db, rule, point, window, pendingCosts, organizationScope);
    if (!assessment) return null;
    const {amount} = assessment;
    const crossed = !subtractDecimal(amount, rule.threshold).startsWith('-');
    const recovery = subtractDecimal(amount, multiplyDecimal(rule.threshold, '0.95'));
    return {
      kind: 'budget_threshold', point, limitMetricId: null, ...assessment, limit: rule.threshold, revision: rule.revision,
      measurement: window.measurement, start: window.start, end: window.end,
      crossed: crossed ? [{ id: crypto.randomUUID(), threshold: rule.threshold }] : [],
      recovered: recovery === '0' || recovery.startsWith('-') ? [rule.threshold] : []
    };
  }));
  return samples.filter((sample) => sample !== null);
}

export async function thresholdAlertWrites(
  db: D1Database, job: CollectionJob, providerId: string, points: readonly ProviderObservation[], pendingCosts: readonly CostRecord[] = [],
  organizationScope?:GitHubOrganizationBudgetScope
): Promise<D1PreparedStatement[]> {
  if (!realProviders.has(providerId)) return [];
  const actual = points.filter((point) => point.observedAt === job.observedAt &&
    point.source === 'api' && point.quality === 'actual' && point.completeness === 'complete');
  const [quotas, budgets] = await Promise.all([
    Object.hasOwn(quotaPairs, providerId) && actual.some((point) => point.kind === 'limit')
      ? quotaAlertSettings(db).then((settings) => quotaSamples(providerId, actual, settings))
      : [],
    providerId === 'cloudflare' || providerId === 'vercel' || providerId === 'moonshot' ? [] : budgetSamples(db, job, actual, pendingCosts, organizationScope)
  ]);
  const samples = [...quotas, ...budgets];
  if (!samples.length) return [];

  // All candidates are revalidated after metric writes in the same collection batch.
  const sampleDay = {
    metricId:"sample.value ->> '$.point.metricId'",connectionId:'?2',currency:"sample.value ->> '$.point.currency'",
    start:"budget_day.value ->> '$[0]'",end:"budget_day.value ->> '$[1]'"
  };
  const candidates = `WITH invalid_ledger_samples AS MATERIALIZED (
    SELECT DISTINCT sample.key AS sample_key
    FROM json_each(?1) sample CROSS JOIN json_each(sample.value,'$.ledgerDays') budget_day
    WHERE (CASE WHEN sample.value ->> '$.organizationSku' IS NOT NULL THEN ${githubOrganizationSkuBudgetDailyAmount(
      sampleDay,"sample.value ->> '$.organizationPayer'","sample.value ->> '$.organizationSku'")}
      WHEN sample.value ->> '$.organizationPayer' IS NOT NULL
      THEN ${githubOrganizationBudgetDailyAmount(sampleDay,"sample.value ->> '$.organizationPayer'")}
      ELSE ${budgetDailyLedgerAmount(sampleDay)} END) IS NOT (budget_day.value ->> '$[2]')
  ), candidates AS (
    SELECT j.value ->> '$.kind' AS kind, j.value ->> '$.point.resourceId' AS resource,
      j.value ->> '$.point.metricId' AS metric, m.currency, m.unit,
      j.value ->> '$.amount' AS amount, j.value ->> '$.limit' AS limit_value,
      j.value ->> '$.start' AS period_start, j.value ->> '$.end' AS period_end,
      j.value -> '$.crossed' AS crossed, j.value -> '$.recovered' AS recovered,
      j.value ->> '$.measurement' AS measurement, m.coverage, m.value AS point_value,
      m.period_start AS point_period_start, m.period_end AS point_period_end, m.provider_updated_at AS point_provider_updated_at
    FROM connections c CROSS JOIN json_each(?1) j
    JOIN metric_current m ON m.connection_id = c.id AND m.resource_id = j.value ->> '$.point.resourceId'
      AND m.metric_id = j.value ->> '$.point.metricId' AND m.currency = COALESCE(j.value ->> '$.point.currency', '')
      AND m.observed_at = ?5 AND m.value = j.value ->> '$.point.value'
    LEFT JOIN invalid_ledger_samples invalid ON invalid.sample_key = j.key
    WHERE c.id = ?2 AND c.generation = ?3 AND c.lease_token = ?4 AND c.provider_id = ?6 AND c.status <> 'paused'
      AND (c.last_collected_at IS NULL OR c.last_collected_at < ?5)
      AND m.source = 'api' AND m.quality = 'actual' AND m.completeness = 'complete'
      AND ${activeGitHubCostDay()}
      AND ${activeOpenRouterObservation}
      AND invalid.sample_key IS NULL
      AND (j.value -> '$.personalDayReceipts' IS NULL OR NOT EXISTS (
        SELECT 1 FROM json_each(j.value,'$.personalDayReceipts') day CROSS JOIN cost_records absent
          ON ${githubPersonalAbsence('absent')} AND absent.resource_id = m.resource_id
          AND absent.charge_period_start = day.value ->> '$[0]'
          AND absent.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ',absent.charge_period_start,'+1 day')
          AND absent.observed_at >= day.value ->> '$[1]'))
      AND m.kind = j.value ->> '$.point.kind' AND m.unit = j.value ->> '$.point.unit'
      AND (
        (j.value ->> '$.kind' = 'quota_threshold'
          AND EXISTS (SELECT 1 FROM quota_alert_settings WHERE id = 1 AND revision = j.value ->> '$.revision')
          AND EXISTS (SELECT 1 FROM metric_current cap WHERE cap.connection_id = c.id AND cap.resource_id = m.resource_id
            AND cap.metric_id = j.value ->> '$.limitMetricId' AND cap.currency = m.currency AND cap.observed_at = ?5
            AND cap.value = j.value ->> '$.limit' AND cap.source = 'api' AND cap.quality = 'actual'
            AND cap.completeness = 'complete' AND cap.kind = 'limit' AND cap.unit = m.unit AND cap.coverage = m.coverage
            AND cap.reset_at = m.reset_at AND cap.period_start IS m.period_start AND cap.period_end IS m.period_end
            AND cap.reset_at = j.value ->> '$.end'))
        OR (j.value ->> '$.kind' = 'budget_threshold' AND m.kind = 'cost' AND m.unit = 'money'
          AND m.coverage = j.value ->> '$.point.coverage'
          AND m.period_start = j.value ->> '$.point.periodStart' AND m.period_end = j.value ->> '$.point.periodEnd'
          AND m.provider_updated_at IS (j.value ->> '$.point.providerUpdatedAt')
          AND EXISTS (SELECT 1 FROM budget_rules r WHERE r.connection_id = c.id AND r.resource_id = m.resource_id
          AND r.metric_id = m.metric_id AND r.currency = m.currency AND r.coverage = m.coverage
          AND r.measurement = j.value ->> '$.measurement' AND r.revision = j.value ->> '$.revision'))
      )
  )`;
  const args = [JSON.stringify(samples), job.connectionId, job.generation, job.leaseToken, job.observedAt, providerId];
  const writes = [
    db.prepare(`${candidates}
      UPDATE threshold_alerts AS a SET resolved_at = ?5 WHERE a.connection_id = ?2 AND a.resolved_at IS NULL
      AND EXISTS (SELECT 1 FROM candidates v
        WHERE v.kind = a.kind AND v.resource = a.resource_id AND v.metric = a.metric_id AND v.currency = a.currency
        AND (v.period_end > a.period_end OR (v.period_end = a.period_end
          AND a.threshold IN (SELECT value FROM json_each(v.recovered)))))
    `).bind(...args),
    db.prepare(`${candidates}
      INSERT INTO threshold_alerts (id, connection_id, kind, resource_id, metric_id, currency, unit, amount, limit_value,
        threshold, period_start, period_end, created_at)
      SELECT x.value ->> '$.id', ?2, v.kind, v.resource, v.metric, v.currency, v.unit, v.amount, v.limit_value,
        x.value ->> '$.threshold', v.period_start, v.period_end, ?5
      FROM candidates v CROSS JOIN json_each(v.crossed) x WHERE true
      ON CONFLICT(connection_id, kind, resource_id, metric_id, currency, period_end, threshold) DO NOTHING
    `).bind(...args)
  ];
  if (budgets.length) {
    writes.push(db.prepare(`${candidates}
      INSERT INTO budget_observations (connection_id, resource_id, metric_id, currency, generation, coverage, measurement,
        period_start, period_end, amount, observed_at, point_value, point_period_start, point_period_end, point_provider_updated_at)
      SELECT ?2, resource, metric, currency, ?3, coverage, measurement, period_start, period_end, amount, ?5,
        point_value, point_period_start, point_period_end, point_provider_updated_at FROM candidates WHERE kind = 'budget_threshold'
      ON CONFLICT(connection_id,resource_id,metric_id,currency) DO UPDATE SET
        generation = excluded.generation, coverage = excluded.coverage, measurement = excluded.measurement,
        period_start = excluded.period_start, period_end = excluded.period_end, amount = excluded.amount,
        observed_at = excluded.observed_at, point_value = excluded.point_value, point_period_start = excluded.point_period_start,
        point_period_end = excluded.point_period_end, point_provider_updated_at = excluded.point_provider_updated_at
      WHERE excluded.generation <> budget_observations.generation OR excluded.observed_at >= budget_observations.observed_at
    `).bind(...args));
  }
  return writes;
}
