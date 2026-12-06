import { digestToken } from '../../../../../packages/core/src/security.ts';
import { quotaUtilizationPercent } from '../../../../../packages/plugin-sdk/src/quota.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { metricUnits } from '../../../../../packages/plugin-sdk/src/types.ts';
import { instant } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { contractAmounts, isContractDate, nextContractRenewal, type ContractSchedule,
  type ContractTerms } from '../../../../../packages/pricing/src/contract-schedule.ts';
import { multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { providerCatalog } from '../../../../../packages/providers/src/catalog.ts';
import { aimlapiWalletCharge, moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { aimlapiAnomalyEvidenceHref, githubAnomalyEvidenceHref, moonshotAnomalyEvidenceHref, openAIAnomalyEvidenceHref, openRouterAnomalyEvidenceHref,
  vercelAnomalyEvidenceHref } from '../cost-anomaly-links.ts';
import { aimlapiCostAnomalyDate } from './aimlapi-cost-anomalies.ts';
import { aimlapiSourceAvailable } from './aimlapi-cost-forecast.ts';
import { aimlapiWalletBalanceSource } from './aimlapi-wallet-receipts.ts';
import { quotaAlertSettings } from './alert-thresholds.ts';
import { loadCloudflareBudgetEvidence } from './cloudflare-budget-evidence.ts';
import { cloudflareAnomalyMetric } from './cloudflare-cost-anomaly-tracking.ts';
import { moonshotOrganizationConnection } from './cost-anomaly-notification-settings.ts';
import { paidContractLinkExists } from './contracts.ts';
import type { Connection } from './data.ts';
import { githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { verifiedMoonshotBill } from './moonshot-bill-coverage.ts';
import { loadMoonshotBudgetEvidence, moonshotBudgetMonth, previousMoonshotBudgetMonth } from './moonshot-budget-evidence.ts';
import { loadMoonshotCostAnomalyEvidence, moonshotCostAnomalyDate } from './moonshot-cost-anomalies.ts';
import { activeMoonshotBalanceEpisode } from './moonshot-wallet-alert-epoch.ts';
import { openRouterActivityMetric } from './openrouter-activity-evidence.ts';
import type { QuotaWindowView } from './quota-windows.ts';
import { vercelBilledMetric } from './vercel-billing-coverage.ts';
import { loadVercelBudgetEvidence, previousVercelBudgetMonth, vercelBudgetMonth } from './vercel-budget-evidence.ts';
import { vercelCostAnomalyDate } from './vercel-cost-anomalies.ts';

export type AttentionItem = {
  id: string;
  category: 'collection' | 'stale' | 'no_data' | 'anomaly' | 'budget' | 'quota' | 'balance' | 'renewal';
  severity: 'critical' | 'warning';
  label: string;
  providerId: string | null;
  href: string;
  incidentHref?: string;
  at: string | null;
  atKind: 'instant' | 'date';
  metricId?: string;
  detailLabel?: string;
  errorCode?: string;
  amount?: {value: string; currency: string | null; unit: string};
  limit?: {value: string; currency: string | null; unit: string};
  utilization?: string;
};

export interface DashboardAttentionScope {
  currency?: string;
  sectionMetrics?: {ids:readonly string[];other:boolean};
  from?: string;
  to?: string;
  observedFrom?: string;
  observedTo?: string;
}

type RenewalPreview = {items:AttentionItem[];more:boolean;unavailable:boolean};
type Candidate = AttentionItem & { sortAt?: string };
type Collector = { connection: Connection; grace: number; createdAt: string | null };
type Reading = { currency: string | null; unit: string | null; amount: string | null; limitValue: string | null };
type AlertReading = Reading & { id: string; connectionId: string; at: string; metricId: string | null };
type BudgetCandidate = (AlertReading & {receiptProvider:null}) |
  {connectionId:string;receiptProvider:'cloudflare'|'vercel'|'moonshot'};
type Incident = AlertReading & {
  openedDay: string; resourceLabel: string | null; connectionLabel?: string; productId?: string | null;
  evidenceConnectionId?: string | null;
};
type AccountIncident = Incident & { evidenceSourceRecordKey: string | null; evidencePublishedThrough: string | null };

const dayMs = 86_400_000;
const snapshotGrace = new Map(providerCatalog.filter(provider => !provider.synthetic).flatMap(provider =>
  provider.jobs.filter(job => job.id === 'snapshot').map(job => [provider.id, 2_000 * job.intervalSeconds] as const)));
const collectionErrorCodes = new Set([
  'invalid_credentials','invalid_timestamp','unauthorized','rate_limited','billing_limit','upstream_error','timeout',
  'response_too_large','invalid_response','invalid_manifest','unsupported_cursor','unknown_provider','plan_required'
]);
const supportedUnits = new Set<string>(metricUnits);

function timestamp(value: string | null): string | null {
  try { return instant(value); } catch { return null; }
}

function displayLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0,160);
}

function safeReading({amount, limitValue, currency, unit}: Reading): Pick<AttentionItem, 'amount' | 'limit'> {
  if (!unit || !supportedUnits.has(unit) || (currency !== null && !/^[A-Z]{3}$/.test(currency))) return {};
  const isDecimal = (value: string | null): value is string =>
    typeof value === 'string' && value.length <= 512 && /^-?\d+(?:\.\d+)?$/.test(value);
  return {
    ...(isDecimal(amount) && {amount:{value:amount,currency,unit}}),
    ...(isDecimal(limitValue) && {limit:{value:limitValue,currency,unit}})
  };
}

function scopedInstant(at: string, scope?: DashboardAttentionScope) {
  return (!scope?.observedFrom || at >= scope.observedFrom) && (!scope?.observedTo || at < scope.observedTo);
}

function collectAttention({connection,grace,createdAt}: Collector, now: number, scope?: DashboardAttentionScope): Candidate | null {
  if (scope?.currency || scope?.sectionMetrics) return null;
  const {id,providerId,label,lastCollectedAt,lastError} = connection;
  const common = {label:displayLabel(label),providerId,href:`/connections/${encodeURIComponent(id)}#collection-state-title`,
    atKind:'instant'} as const;
  if (lastError) {
    if (scope?.from || scope?.to || scope?.observedFrom || scope?.observedTo) return null;
    return {...common,id:'collection:' + id,category:'collection',severity:'critical',at:null,
      errorCode:collectionErrorCodes.has(lastError) ? lastError : 'collection_failed'};
  }
  const at = lastCollectedAt === null ? createdAt : timestamp(lastCollectedAt);
  if (!at || (createdAt && at < createdAt) || Date.parse(at) > now - grace || !scopedInstant(at,scope)) return null;
  const category = lastCollectedAt === null ? 'no_data' : 'stale';
  return {...common,id:category + ':' + id,category,severity:'warning',at};
}

// JSON IDs come from the current dashboard's at-most-200 connections. Each branch seeks its own index
// on a known eligible connection before trimming the combined result to the requested display size.
const eligibleCollectors = `FROM json_each(?1) ids CROSS JOIN connections c
  ON c.id = ids.value ->> '$[0]' AND c.provider_id = ids.value ->> '$[1]' AND c.status <> 'paused'`;
const budgetFields = `a.id,a.connection_id AS connectionId,a.created_at AS at,a.metric_id AS metricId,
  NULLIF(a.currency,'') AS currency,a.unit,a.amount,a.limit_value AS limitValue`;
const accountIncidentFields = `a.id AS id,a.connection_id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,a.metric_id AS metricId,
  NULL AS resourceLabel,a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,
  a.recovery_threshold AS limitValue`;
const actionableVercelIncident = `i.metric_id='${vercelBilledMetric}' AND i.currency='USD'
  AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.opened_at<=?2`;
const publishedAimlapiWallet = `c.provider_id='aimlapi' AND c.status IN ('connected','partial') AND c.last_collected_at<=?2
  AND (c.status='connected' OR c.last_attempt_at<=round(unixepoch(c.last_collected_at,'subsec')*1000))
  AND ${aimlapiSourceAvailable(aimlapiWalletBalanceSource)}`;

/** A grouped candidate is selected inside its own, provider-specific index and date convention. */
function scopedEventSql(scope: DashboardAttentionScope | undefined, parameter: string,
  {metric,currency,at,day}: {metric:string;currency:string;at:string;day?:boolean}) {
  if (!scope) return '';
  const section = scope.sectionMetrics;
  const from = parameter + (day ? " ->> '$.from'" : " ->> '$.observedFrom'");
  const to = parameter + (day ? " ->> '$.to'" : " ->> '$.observedTo'");
  const currencyFilter = `${parameter} ->> '$.currency'`;
  return `AND (${currencyFilter} IS NULL OR ${currency} = (${currencyFilter}))
    AND (${from} IS NULL OR ${at} >= (${from}))
    AND (${to} IS NULL OR ${at} ${day ? '<=' : '<'} (${to}))
    ${section ? `AND ${metric} IS NOT NULL AND (${metric}) ${section.other ? 'NOT IN' : 'IN'}
      (SELECT value FROM json_each(${parameter},'$.sectionMetrics.ids'))` : ''}`;
}

async function verifiedBudgetAlerts(db:D1Database,candidates:BudgetCandidate[],now:string,
  closedVercelPeriod?:string,closedMoonshotPeriod?:string,scope?:DashboardAttentionScope) {
  const cloudflareIds=candidates.filter(row=>row.receiptProvider==='cloudflare').map(row=>row.connectionId);
  const vercelIds=candidates.filter(row=>row.receiptProvider==='vercel').map(row=>row.connectionId);
  const moonshotIds=candidates.filter(row=>row.receiptProvider==='moonshot').map(row=>row.connectionId);
  const date=new Date(now);
  const [cloudflare,vercel,moonshot]=await Promise.all([
    cloudflareIds.length ? loadCloudflareBudgetEvidence(db,date,cloudflareIds) : null,
    vercelIds.length ? loadVercelBudgetEvidence(db,date,vercelIds,closedVercelPeriod) : null,
    moonshotIds.length ? loadMoonshotBudgetEvidence(db,date,moonshotIds,closedMoonshotPeriod) : null
  ]);
  const keys=[
    ...(cloudflare ? [...cloudflare.values()].flatMap(scope=>[...scope.assessments]
      .map(([key,{amount}])=>[scope.connectionId,...JSON.parse(key) as [string,string],scope.periodStart,scope.periodEnd,'cloudflare',amount])) : []),
    ...(vercel ? [...vercel.values()].flatMap(scope=>scope.assessment && !scope.paused
      ? [[scope.connectionId,vercelBilledMetric,'USD',scope.periodStart,scope.periodEnd,'vercel',scope.assessment.amount]] : []) : []),
    ...(moonshot ? [...moonshot.values()].flatMap(scope=>scope.assessment && !scope.paused && scope.payer && scope.currency
      ? [[scope.connectionId,moonshotDailyCharge,scope.currency,scope.periodStart,scope.periodEnd,'moonshot',scope.assessment.amount,
        scope.payer]] : []) : [])
  ];
  if (!keys.length) return [];
  // Filter incomplete receipts before applying the display cap.
  const {results} = await db.prepare(`SELECT ${budgetFields},eligible.value ->> 6 AS assessedAmount
    FROM json_each(?1) eligible CROSS JOIN budget_rules r
      ON r.connection_id=eligible.value ->> 0 AND r.metric_id=eligible.value ->> 1 AND r.currency=eligible.value ->> 2
      AND r.resource_id='account' AND r.coverage='account' AND r.measurement='daily'
    CROSS JOIN threshold_alerts a ON a.connection_id=r.connection_id AND a.resource_id=r.resource_id AND
      a.metric_id=r.metric_id AND a.currency=r.currency AND a.threshold=r.threshold AND
      a.kind='budget_threshold' AND a.period_start=eligible.value ->> 3 AND a.period_end=eligible.value ->> 4
      AND a.resolved_at IS NULL AND a.created_at<=?2
      ${scopedEventSql(scope,'?3',{metric:'a.metric_id',currency:'a.currency',at:'a.created_at'})}
      AND (eligible.value ->> 5<>'moonshot' OR (r.source_account_key=eligible.value ->> 7 AND a.source_account_key=r.source_account_key
        AND NOT EXISTS (SELECT 1 FROM moonshot_forecast_payers p WHERE p.connection_id=r.connection_id
          AND (p.billing_account_key<>r.source_account_key OR p.currency<>r.currency))))
    JOIN connections c ON c.id=r.connection_id AND c.provider_id=eligible.value ->> 5 AND c.status<>'paused'
  `).bind(JSON.stringify(keys),now,...(scope ? [JSON.stringify(scope)] : [])).all<AlertReading & {assessedAmount:string}>();
  return results.flatMap(({assessedAmount:amount,...row}) => {
    if (!row.metricId || !row.currency) return [];
    const {limit} = safeReading(row);
    if (!limit || subtractDecimal(amount,limit.value).startsWith('-')) return [];
    return [{...row,amount}];
  });
}

async function financialAttention(db: D1Database, collectors: Map<string, Collector>, now: string, take: number,
  scope?: DashboardAttentionScope) {
  if (!collectors.size) return [];
  const allowed = JSON.stringify([...collectors.values()].map(({connection: c}) => [c.id,c.providerId]));
  const month = utcCalendarMonth(now);
  const date = new Date(now);
  const params = scope ? [JSON.stringify({...scope,vercelLatest:vercelCostAnomalyDate(undefined,date)})] : [];
  const scopedBudget = scopedEventSql(scope,'?10',{metric:'b.metric_id',currency:'b.currency',at:'b.created_at'});
  // Keep the global legacy fallback until a saved organization can disprove that scope.
  const legacyMoonshotPayer = `NOT EXISTS (SELECT 1 FROM moonshot_forecast_payers p WHERE p.connection_id=c.id
    AND (p.billing_account_key IS NOT i.billing_account_key OR p.currency IS NOT i.currency))`;
  const incident = (metric = 'i.metric_id', vercel = false, alias = 'i') => scope
    ? `${scopedEventSql(scope,'?4',{metric,currency:alias+'.currency',at:alias+'.opened_day',day:true})}
      AND ${alias}.opened_day=date(${alias}.opened_day,'+0 days') AND ${alias}.opened_day<=substr(?2,1,10)
      ${vercel ? `AND ${alias}.opened_day>='0001-01-30' AND ${alias}.opened_day<=(?4 ->> '$.vercelLatest')` : ''}`
    : '';
  const currentPacific = vercelBudgetMonth(date);
  const closedPacific = currentPacific.through === currentPacific.periodStart ? previousVercelBudgetMonth(date) : undefined;
  const pacific = closedPacific ?? currentPacific;
  const currentShanghai=moonshotBudgetMonth(date);
  const priorShanghai=currentShanghai.through===currentShanghai.periodStart ? previousMoonshotBudgetMonth(date) : null;
  const closedShanghai=priorShanghai && priorShanghai.through===priorShanghai.periodEnd ? priorShanghai : null;
  const shanghai=closedShanghai ?? currentShanghai;
  const [budgets,balances,accounts,dimensions] = await Promise.all([
    db.prepare(`WITH standard AS (
        SELECT ${budgetFields},NULL AS receiptProvider
        ${eligibleCollectors}
        CROSS JOIN threshold_alerts a ON a.id IN (
          SELECT b.id FROM threshold_alerts b INDEXED BY dashboard_open_budget
          WHERE b.connection_id = c.id AND b.kind = 'budget_threshold' AND b.resolved_at IS NULL AND b.created_at <= ?2
          ${scopedBudget}
          ORDER BY b.created_at DESC,b.id LIMIT ?3)
        WHERE c.provider_id NOT IN ('cloudflare','vercel','moonshot')
        ORDER BY a.created_at DESC,a.id LIMIT ?3
      )
      SELECT * FROM standard
      UNION ALL
      SELECT NULL,c.id,NULL,NULL,NULL,NULL,NULL,NULL,c.provider_id
      ${eligibleCollectors}
      WHERE c.provider_id IN ('cloudflare','vercel','moonshot') AND EXISTS (
        SELECT 1 FROM threshold_alerts b INDEXED BY dashboard_open_budget
        WHERE b.connection_id=c.id AND b.kind='budget_threshold' AND b.resolved_at IS NULL AND b.created_at<=?2
          ${scopedBudget}
          AND b.period_start=CASE c.provider_id WHEN 'vercel' THEN ?6 WHEN 'moonshot' THEN ?8 ELSE ?4 END
          AND b.period_end=CASE c.provider_id WHEN 'vercel' THEN ?7 WHEN 'moonshot' THEN ?9 ELSE ?5 END AND b.resource_id='account'
      )`).bind(allowed,now,take,month.periodStart,month.periodEnd,pacific.periodStart,pacific.periodEnd,
        shanghai.periodStart,shanghai.periodEnd,...params).all<BudgetCandidate>(),
    db.prepare(`SELECT a.id,c.id AS connectionId,a.created_at AS at,d.metric_id AS metricId,
        NULLIF(d.currency,'') AS currency,'money' AS unit,d.amount,d.threshold AS limitValue
      ${eligibleCollectors}
      CROSS JOIN alerts a INDEXED BY open_alert ON a.connection_id = c.id AND a.kind = 'low_balance'
        AND a.resolved_at IS NULL AND a.created_at <= ?2
      LEFT JOIN balance_alert_details d ON d.alert_id = a.id
      WHERE ${activeMoonshotBalanceEpisode('c','a','d')}
      ${scopedEventSql(scope,'?4',{metric:'d.metric_id',currency:'d.currency',at:'a.created_at'})}
      ORDER BY a.created_at DESC,a.id LIMIT ?3`).bind(allowed,now,take,...params).all<AlertReading>(),
    db.prepare(`SELECT ${accountIncidentFields},c.label AS connectionLabel,NULL AS evidenceConnectionId,
        NULL AS evidenceSourceRecordKey,NULL AS evidencePublishedThrough
      ${eligibleCollectors}
      CROSS JOIN cost_anomaly_incidents a ON a.id = (
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY dashboard_open_account_anomaly
        WHERE i.connection_id = c.id AND i.metric_id = CASE c.provider_id WHEN 'cloudflare' THEN '${cloudflareAnomalyMetric}'
          WHEN 'openrouter' THEN '${openRouterActivityMetric}'
          WHEN 'moonshot' THEN '${moonshotDailyCharge}'
          WHEN 'github' THEN '${githubPersonalMeteredMetric}'
          ELSE c.provider_id || '.daily_cost' END
          AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.opened_at <= ?2 AND i.cloudflare_product_label IS NULL
          ${scope ? '' : `AND (c.provider_id<>'moonshot' OR (${moonshotOrganizationConnection} AND ${legacyMoonshotPayer}))`}
        ${incident()}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE c.provider_id IN ('anthropic','oci','cloudflare','openrouter','github','openai'${scope ? '' : ",'moonshot'"})
        AND (c.provider_id<>'openai' OR c.id=(SELECT openai_connection_id FROM cost_anomaly_notification_settings WHERE id=1))
      UNION ALL
      SELECT ${accountIncidentFields},origin.label AS connectionLabel,NULL AS evidenceConnectionId,
        NULL AS evidenceSourceRecordKey,NULL AS evidencePublishedThrough
      ${eligibleCollectors}
      LEFT JOIN cost_anomaly_progress p ON (p.connection_id,p.metric_id,p.currency)=(c.id,'${vercelBilledMetric}','USD')
      CROSS JOIN cost_anomaly_incidents a ON a.id = CASE
        WHEN p.last_assessed_billing_account_key IS NULL THEN (
          SELECT i.id FROM cost_anomaly_incidents i INDEXED BY dashboard_open_account_anomaly
          WHERE i.connection_id=c.id AND ${actionableVercelIncident} ${incident('i.metric_id',true)}
          ORDER BY i.opened_at DESC,i.id LIMIT 1)
        WHEN p.last_assessed_generation=c.generation THEN (
          SELECT i.id FROM cost_anomaly_incidents i INDEXED BY vercel_cost_anomaly_active_account
          WHERE i.billing_account_key=p.last_assessed_billing_account_key AND ${actionableVercelIncident} ${incident('i.metric_id',true)})
      END
      JOIN connections origin ON origin.id=a.connection_id AND origin.provider_id='vercel'
      WHERE c.provider_id='vercel' AND c.id=(SELECT vercel_connection_id FROM cost_anomaly_notification_settings WHERE id=1)
      UNION ALL
      SELECT a.id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,a.metric_id AS metricId,
        NULL AS resourceLabel,a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,
        a.recovery_threshold AS limitValue,c.label AS connectionLabel,NULL AS evidenceConnectionId,
        NULL AS evidenceSourceRecordKey,NULL AS evidencePublishedThrough
      ${eligibleCollectors}
      JOIN aimlapi_wallet_forecast_receipts wallet ON wallet.connection_id=c.id AND wallet.generation=c.generation
        AND wallet.collected_at<=c.last_collected_at
      JOIN cost_anomaly_incidents a ON a.billing_account_key=wallet.billing_account_key
        AND a.metric_id='${aimlapiWalletCharge}' AND a.currency='USD' AND a.resolved_at IS NULL AND a.acknowledged_at IS NULL AND a.opened_at<=?2
      WHERE ${publishedAimlapiWallet} ${incident('a.metric_id',false,'a')}
        AND c.id=(SELECT aimlapi_connection_id FROM cost_anomaly_notification_settings WHERE id=1)
      ${scope ? `UNION ALL
      SELECT a.id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,a.metric_id AS metricId,
        NULL AS resourceLabel,a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,
        a.recovery_threshold AS limitValue,c.label AS connectionLabel,a.connection_id AS evidenceConnectionId,
        json_array(a.metric_id,a.billing_account_key,a.opened_day) AS evidenceSourceRecordKey,
        evidence.last_collected_at AS evidencePublishedThrough
      ${eligibleCollectors}
      JOIN moonshot_forecast_payers payer ON payer.connection_id=c.id AND payer.observed_at<=c.last_collected_at
        AND c.last_collected_at<=?2
      CROSS JOIN cost_anomaly_incidents a ON a.id=(
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY moonshot_cost_anomaly_active_account
        WHERE i.billing_account_key=payer.billing_account_key AND i.currency=payer.currency AND i.metric_id='${moonshotDailyCharge}'
          AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.opened_at<=?2
          ${incident()}
          -- A replacement credential can show a historical incident, but its origin must
          -- still supply a published dated bill.
          AND (i.connection_id=c.id OR EXISTS (
            SELECT 1 FROM connections origin JOIN cost_records bill ON bill.connection_id=origin.id
              AND bill.source_record_key=json_array(i.metric_id,i.billing_account_key,i.opened_day)
            WHERE origin.id=i.connection_id AND origin.provider_id='moonshot' AND bill.billing_currency=i.currency
              AND bill.billing_account_key=i.billing_account_key AND bill.observed_at<=origin.last_collected_at
              AND origin.last_collected_at<=?2 AND bill.reported_cost IS NOT NULL AND ${verifiedMoonshotBill('bill')})))
      JOIN connections evidence ON evidence.id=a.connection_id
      WHERE ${moonshotOrganizationConnection}` : ''}
      ORDER BY at DESC,id LIMIT ?3`).bind(allowed,now,take,...params).all<AccountIncident>(),
    // D1 accepts at most five terms in one compound SELECT.
    db.prepare(`WITH existing_dimensions AS (
      SELECT a.id AS id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,
        CASE a.scope_kind WHEN 'service' THEN 'oci.daily_service_cost' ELSE 'oci.daily_resource_cost' END AS metricId,
        a.resource_label AS resourceLabel,a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,
        a.recovery_threshold AS limitValue
      ${eligibleCollectors}
      CROSS JOIN oci_cost_dimension_incidents a ON a.id = (
        SELECT i.id FROM oci_cost_dimension_incidents i INDEXED BY dashboard_open_oci_dimension
        WHERE i.connection_id = c.id AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.opened_at <= ?2
        ${incident("CASE i.scope_kind WHEN 'service' THEN 'oci.daily_service_cost' ELSE 'oci.daily_resource_cost' END")}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE c.provider_id = 'oci'
      UNION ALL
      SELECT a.id AS id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,a.metric_id AS metricId,
        a.cloudflare_product_label AS resourceLabel,a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,
        a.recovery_threshold AS limitValue
      ${eligibleCollectors}
      CROSS JOIN cost_anomaly_incidents a ON a.id = (
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY dashboard_open_cloudflare_product
        WHERE i.connection_id = c.id AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.opened_at <= ?2
          AND i.cloudflare_product_label IS NOT NULL
        ${incident('i.metric_id')}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE c.provider_id = 'cloudflare'
      UNION ALL
      SELECT a.id AS id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,
        'cloudflare.daily_zone_billed_usage_cost' AS metricId,a.cloudflare_zone_label AS resourceLabel,
        a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,a.recovery_threshold AS limitValue
      ${eligibleCollectors}
      CROSS JOIN cost_anomaly_incidents a ON a.id = (
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY dashboard_open_cloudflare_zone
        WHERE i.connection_id = c.id AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.opened_at <= ?2
          AND i.cloudflare_zone_id IS NOT NULL
        ${incident(`'cloudflare.daily_zone_billed_usage_cost'`)}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE c.provider_id = 'cloudflare'
      UNION ALL
      SELECT a.id AS id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,
        '${openRouterActivityMetric}' AS metricId,a.openrouter_group_label AS resourceLabel,
        a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,a.recovery_threshold AS limitValue
      ${eligibleCollectors}
      CROSS JOIN cost_anomaly_incidents a ON a.id = (
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY dashboard_open_openrouter_group
        WHERE i.connection_id = c.id AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.opened_at <= ?2
          AND i.openrouter_group_kind IS NOT NULL
        ${incident(`'${openRouterActivityMetric}'`)}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE c.provider_id = 'openrouter' AND c.id = (SELECT openrouter_connection_id FROM cost_anomaly_notification_settings
        WHERE id=1 AND openrouter_group_connection_id=openrouter_connection_id)
      UNION ALL
      SELECT a.id AS id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,
        '${githubPersonalMeteredMetric}' AS metricId,a.github_product_label AS resourceLabel,
        a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,a.recovery_threshold AS limitValue
      ${eligibleCollectors}
      CROSS JOIN cost_anomaly_incidents a ON a.id = (
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY dashboard_open_github_product
        WHERE i.github_product_last_connection_id=c.id AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL
          -- The incident writer verifies the exact evidence when stamping the receipt.
          AND i.github_product_generation=c.generation AND i.github_product_last_receipt_at<=c.last_collected_at
          AND c.last_collected_at<=?2 AND i.opened_at<=?2 AND i.github_product_id IS NOT NULL
        ${incident(`'${githubPersonalMeteredMetric}'`)}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE c.provider_id = 'github' AND c.id = (SELECT github_connection_id FROM cost_anomaly_notification_settings
        WHERE id=1 AND github_product_connection_id=github_connection_id)
      )
      SELECT *,NULL AS productId,NULL AS evidenceConnectionId FROM existing_dimensions
      UNION ALL
      SELECT a.id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,
        '${aimlapiWalletCharge}' AS metricId,a.aimlapi_model_label AS resourceLabel,
        a.currency,'money' AS unit,a.opening_assessment ->> '$.observed' AS amount,a.recovery_threshold AS limitValue,
        NULL AS productId,NULL AS evidenceConnectionId
      FROM cost_anomaly_notification_settings s
      CROSS JOIN connections c ON c.id=s.aimlapi_model_connection_id
      CROSS JOIN aimlapi_wallet_forecast_receipts wallet ON wallet.connection_id=c.id AND wallet.generation=c.generation
        AND wallet.observed_at<=wallet.collected_at AND wallet.collected_at<=c.last_collected_at
      CROSS JOIN cost_anomaly_incidents a ON a.id = (
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY dashboard_open_aimlapi_model
        WHERE i.aimlapi_model_last_connection_id=c.id AND i.aimlapi_model_generation=c.generation
          AND i.billing_account_key=wallet.billing_account_key AND i.aimlapi_model_last_receipt_at<=wallet.collected_at
          AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.opened_at<=?2 AND i.aimlapi_model_id IS NOT NULL
        ${incident(`'${aimlapiWalletCharge}'`)}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE s.id=1 AND s.aimlapi_model_connection_id=s.aimlapi_connection_id AND ${publishedAimlapiWallet}
        AND EXISTS (SELECT 1 FROM json_each(?1) ids WHERE (ids.value ->> '$[0]',ids.value ->> '$[1]')=(c.id,'aimlapi'))
      UNION ALL
      SELECT a.id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,
        '${moonshotDailyCharge}' AS metricId,a.moonshot_product_label AS resourceLabel,a.currency,'money' AS unit,
        a.opening_assessment ->> '$.observed' AS amount,a.recovery_threshold AS limitValue,
        a.moonshot_product_id AS productId,a.connection_id AS evidenceConnectionId
      FROM cost_anomaly_notification_settings s
      CROSS JOIN connections c ON c.id=s.moonshot_product_connection_id
      CROSS JOIN moonshot_forecast_payers payer ON payer.connection_id=c.id AND payer.observed_at<=c.last_collected_at
      CROSS JOIN cost_anomaly_incidents a ON a.id=(
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY dashboard_open_moonshot_product
        WHERE i.moonshot_product_last_connection_id=c.id AND i.billing_account_key=payer.billing_account_key
          AND i.currency=payer.currency AND i.moonshot_product_generation=c.generation
          AND i.moonshot_product_last_receipt_at<=c.last_collected_at AND i.opened_at<=?2
          AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.moonshot_product_id IS NOT NULL
        ${incident(`'${moonshotDailyCharge}'`)}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE s.id=1 AND s.moonshot_product_connection_id=s.moonshot_connection_id
        AND ${moonshotOrganizationConnection} AND c.status IN ('connected','partial') AND c.last_collected_at<=?2
        AND EXISTS (SELECT 1 FROM json_each(?1) ids WHERE (ids.value ->> '$[0]',ids.value ->> '$[1]')=(c.id,'moonshot'))
      UNION ALL
      SELECT a.id,c.id AS connectionId,a.opened_at AS at,a.opened_day AS openedDay,
        '${vercelBilledMetric}' AS metricId,a.vercel_product_label AS resourceLabel,a.currency,'money' AS unit,
        a.opening_assessment ->> '$.observed' AS amount,a.recovery_threshold AS limitValue,
        a.vercel_product_id AS productId,a.connection_id AS evidenceConnectionId
      FROM cost_anomaly_notification_settings s
      CROSS JOIN connections c ON c.id=s.vercel_product_connection_id
      CROSS JOIN cost_anomaly_progress p ON p.connection_id=c.id AND p.metric_id='${vercelBilledMetric}'
        AND p.currency='USD'
      CROSS JOIN cost_anomaly_incidents a ON a.id=(
        SELECT i.id FROM cost_anomaly_incidents i INDEXED BY vercel_product_anomaly_active
        WHERE i.vercel_product_last_connection_id=c.id AND i.billing_account_key=CASE
          WHEN p.last_assessed_generation=c.generation AND p.last_assessed_billing_account_key IS NOT NULL
            AND (p.vercel_product_assessed_generation IS NOT c.generation OR p.last_assessed_day>=p.vercel_product_assessed_day)
          THEN p.last_assessed_billing_account_key
          WHEN p.vercel_product_assessed_generation=c.generation THEN p.vercel_product_billing_account_key END
          AND i.vercel_product_generation=c.generation AND i.vercel_product_last_receipt_at<=c.last_collected_at AND i.opened_at<=?2
          AND i.resolved_at IS NULL AND i.acknowledged_at IS NULL AND i.vercel_product_id IS NOT NULL
        ${incident(`'${vercelBilledMetric}'`,true)}
        ORDER BY i.opened_at DESC,i.id LIMIT 1)
      WHERE s.id=1 AND s.vercel_product_connection_id=s.vercel_connection_id
        AND c.provider_id='vercel' AND c.status IN ('connected','partial') AND c.last_collected_at<=?2
        AND (c.last_error IS NULL OR c.last_error<>'vercel_organization_billed')
        AND (p.pending_billing_account_key IS NULL OR p.pending_generation<>c.generation
          OR p.pending_billing_account_key=a.billing_account_key)
        AND EXISTS (SELECT 1 FROM json_each(?1) ids WHERE (ids.value ->> '$[0]',ids.value ->> '$[1]')=(c.id,'vercel'))
      ORDER BY at DESC,id LIMIT ?3`).bind(allowed,now,take,...params).all<Incident>()
  ]);
  const connectionEvidence = (id: string) => {
    const {label,providerId} = collectors.get(id)!.connection;
    return {label:displayLabel(label),providerId};
  };
  function alertItem(category: 'budget' | 'balance', row: AlertReading): Candidate {
    const linkedId = encodeURIComponent(row.id);
    return {...connectionEvidence(row.connectionId),id:category + ':' + row.id,category,
      severity:category === 'budget' ? 'critical' : 'warning',at:timestamp(row.at),atKind:'instant',
      href:`/alerts?alert=${linkedId}#alert-${linkedId}`,...(row.metricId && {metricId:row.metricId}),...safeReading(row)};
  }
  function incidentItem(row: Incident): Candidate | null {
    if (!isContractDate(row.openedDay) || row.openedDay > now.slice(0,10)) return null;
    const vercel = row.metricId === vercelBilledMetric;
    const aimlapi = row.metricId === aimlapiWalletCharge;
    if (vercel && !vercelCostAnomalyDate(row.openedDay,new Date(now))) return null;
    // The selected credential can verify a payer whose episode opened under an earlier connection.
    const subject = vercel && row.connectionLabel !== undefined
      ? {label:displayLabel(row.connectionLabel),providerId:'vercel'}
      : connectionEvidence(row.connectionId);
    const linkedId = encodeURIComponent(row.id);
    const detailLabel = row.resourceLabel && displayLabel(row.resourceLabel);
    const incidentHref = `/costs?incident=${linkedId}#cost-anomaly-${linkedId}`;
    let href = incidentHref;
    if (row.metricId === openRouterActivityMetric && !detailLabel) href = openRouterAnomalyEvidenceHref(row.connectionId,row.openedDay);
    if (row.metricId === moonshotDailyCharge) {
      href = moonshotAnomalyEvidenceHref(row.evidenceConnectionId ?? row.connectionId,row.openedDay,row.productId ?? undefined);
    }
    if (row.metricId === githubPersonalMeteredMetric && !detailLabel) href = githubAnomalyEvidenceHref(row.connectionId,row.openedDay);
    if (row.metricId === 'openai.daily_cost') href = openAIAnomalyEvidenceHref(row.connectionId,row.openedDay);
    if (vercel) href = vercelAnomalyEvidenceHref(row.evidenceConnectionId ?? row.connectionId,row.openedDay,row.productId ?? undefined);
    if (aimlapi && aimlapiCostAnomalyDate(row.openedDay,new Date(now))) href = aimlapiAnomalyEvidenceHref(row.connectionId,row.openedDay);
    return {...subject,id:'anomaly:' + row.id,category:'anomaly',severity:'warning',
      at:row.openedDay,atKind:'date',sortAt:row.at,href,
      ...((vercel || aimlapi || row.productId) && {incidentHref}),
      ...(row.metricId && {metricId:row.metricId}),...(detailLabel && {detailLabel}),...safeReading(row)};
  }
  const accountsWithEvidence = async () => {
    // The scoped route has one selected connection and the payer index admits at
    // most one Kimi account candidate. Reuse the linked review's bounded bill read
    // for a different credential, including mixed payer and contrary receipt checks.
    const candidate = accounts.results.find(row=>row.metricId===moonshotDailyCharge &&
      row.evidenceConnectionId && row.evidenceConnectionId!==row.connectionId);
    if (!candidate?.evidenceConnectionId) return accounts.results;
    const day = moonshotCostAnomalyDate(candidate.openedDay,date);
    const evidence = day ? await loadMoonshotCostAnomalyEvidence(db,{observedThrough:now,date:day,connectionId:candidate.evidenceConnectionId}) : null;
    if (evidence?.state==='ready' && evidence.candidate?.receiptState==='comparable' &&
      evidence.rows.some(row=>row.date===day && row.sourceRecordKey===candidate.evidenceSourceRecordKey &&
        row.currency===candidate.currency && row.observedAt<=(candidate.evidencePublishedThrough ?? ''))) return accounts.results;
    return accounts.results.filter(row=>row!==candidate);
  };
  const [verified,verifiedAccounts] = await Promise.all([
    verifiedBudgetAlerts(db,budgets.results,now,closedPacific?.periodStart,closedShanghai?.periodStart,scope),
    accountsWithEvidence()
  ]);
  const verifiedBudgets = [...budgets.results.filter(row => row.receiptProvider === null),...verified]
    .sort((a,b) => compare(b.at,a.at) || compare(a.id,b.id)).slice(0,take);
  return [...verifiedBudgets.map(row => alertItem('budget',row)),...balances.results.map(row => alertItem('balance',row)),
    ...[...verifiedAccounts,...dimensions.results].map(incidentItem).filter(item => item !== null)];
}

async function quotaAttention(db: D1Database, collectors: Map<string, Collector>, windows: readonly QuotaWindowView[], now: string,
  scope?: DashboardAttentionScope) {
  const eligible = windows.flatMap(window => {
    const collector = collectors.get(window.connectionId);
    if (!collector || collector.connection.providerId !== window.providerId || window.availability !== 'available' ||
      (window.kind !== 'free_tier' && window.kind !== 'included') || window.quality !== 'actual' || window.coverage !== 'complete' ||
      window.limitKind !== 'finite' || window.used === null || window.limit === null) return [];
    const section = scope?.sectionMetrics;
    if (scope?.currency && window.currency !== scope.currency ||
      section && section.ids.includes(window.metricKey) === section.other) return [];
    const observedAt = timestamp(window.observedAt);
    const ended = [window.windowEnd,window.resetAt].some(value => value !== null && (timestamp(value) ?? '') <= now);
    const starts = window.windowStart === null ? null : timestamp(window.windowStart);
    if (!observedAt || !scopedInstant(observedAt,scope) || (collector.createdAt && observedAt < collector.createdAt) || observedAt > now ||
      Date.parse(now) - Date.parse(observedAt) >= collector.grace ||
      ended || (window.windowStart !== null && (!starts || starts > observedAt))) return [];
    return [{collector,window,observedAt,used:window.used,limit:window.limit}];
  });
  if (!eligible.length) return [];
  const {thresholds} = await quotaAlertSettings(db);
  const threshold = Math.min(...thresholds);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100) return [];

  const candidates = new Map<string,Candidate>();
  for (const {collector:{connection},window,observedAt,used,limit} of eligible) {
    const scaledLimit = multiplyDecimal(limit,String(threshold));
    if (scaledLimit === '0' || scaledLimit.startsWith('-') ||
      subtractDecimal(multiplyDecimal(used,'100'),scaledLimit).startsWith('-')) continue;
    const utilization = quotaUtilizationPercent(window);
    if (utilization === null) continue;
    const id = JSON.stringify([window.connectionId,window.metricKey,window.scope,window.scopeId,window.kind,
      window.unit,window.currency,window.windowType,window.windowCadence ?? null,window.windowId]);
    const detailLabel = window.resourceName && displayLabel(window.resourceName);
    const severity = subtractDecimal(used,limit).startsWith('-') ? 'warning' : 'critical';
    if ((candidates.get(id)?.at ?? '') >= observedAt) continue;
    candidates.set(id,{id,category:'quota',severity,label:displayLabel(connection.label),providerId:connection.providerId,
      href:'/usage#quotas',at:observedAt,atKind:'instant',metricId:window.metricKey,utilization,...(detailLabel && {detailLabel}),
      ...safeReading({amount:used,limitValue:limit,currency:window.currency,unit:window.unit})});
  }
  return [...candidates.values()];
}

async function renewalAttention(db: D1Database, today: string, through: string, take: number): Promise<Candidate[]> {
  // Contract creation already enforces the 250 active-row cap. Read only schedule fields to project upcoming occurrences.
  const {results} = await db.prepare(`SELECT id,cadence,starts_on AS startsOn,ends_on AS endsOn,first_renewal_on AS firstRenewalOn
    FROM fixed_contracts WHERE archived_at IS NULL ORDER BY name,id LIMIT 250`).all<ContractSchedule & {id: string}>();
  const upcoming = results.flatMap(schedule => {
    const renewal = nextContractRenewal(schedule,today);
    return renewal && renewal <= through ? [{...schedule,renewal}] : [];
  });
  if (!upcoming.length) return [];
  const unpaid = await db.prepare(`SELECT c.id,c.name,c.cadence,c.amount,c.currency,c.tax_treatment AS taxTreatment,
      c.tax_amount AS taxAmount,p.provider_id AS providerId,r.value ->> '$.renewal' AS renewal
    FROM json_each(?1) r CROSS JOIN fixed_contracts c ON c.id = r.value ->> '$.id'
    LEFT JOIN connections p ON p.id = c.connection_id
    WHERE c.archived_at IS NULL AND c.cadence = r.value ->> '$.cadence' AND c.starts_on = r.value ->> '$.startsOn'
      AND c.ends_on IS r.value ->> '$.endsOn' AND c.first_renewal_on = r.value ->> '$.firstRenewalOn'
      AND p.provider_id IS NOT 'fixture' AND NOT ${paidContractLinkExists('c.id',"r.value ->> '$.renewal'")}
    ORDER BY renewal,c.id LIMIT ?2`).bind(JSON.stringify(upcoming),take)
    .all<ContractTerms & {id: string; name: string; cadence: ContractSchedule['cadence']; providerId: string | null; renewal: string}>();

  return unpaid.results.map(row => {
    const {payable} = contractAmounts(row,row.cadence);
    return {id:'renewal:' + row.id,category:'renewal',severity:'warning',label:displayLabel(row.name),
      providerId:row.providerId && snapshotGrace.has(row.providerId) ? row.providerId : null,
      href:`/costs/contracts/${encodeURIComponent(row.id)}`,at:row.renewal,atKind:'date',
      ...(payable && {amount:{value:payable.amount,currency:payable.currency,unit:'money'}})};
  });
}

const categoryOrder = {collection:0,budget:1,anomaly:2,balance:3,quota:4,stale:6,no_data:7,renewal:8};
const priority = (item: Candidate, tomorrow: string) =>
  item.category === 'renewal' && item.at !== null && item.at <= tomorrow ? 5 : categoryOrder[item.category];
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export async function loadDashboardAttention(db: D1Database, options: {
  connections: readonly Connection[];
  windows: readonly QuotaWindowView[];
  now: Date;
  expanded?: boolean;
  scope?: DashboardAttentionScope;
  readRenewals?: (limit:number)=>Promise<RenewalPreview>;
}): Promise<{items: AttentionItem[]; more: boolean; unavailable?: true}> {
  const time = options.now.getTime();
  const now = options.now.toISOString();
  const tomorrow = new Date(time + dayMs).toISOString().slice(0,10);
  const through = new Date(time + 7 * dayMs).toISOString().slice(0,10);
  const cap = options.expanded ? 24 : 8;
  const collectors = new Map<string,Collector>();
  for (const connection of options.connections) {
    const grace = snapshotGrace.get(connection.providerId);
    const createdAt = timestamp(connection.createdAt);
    if (grace !== undefined && (!createdAt || createdAt <= now) && connection.status !== 'paused') {
      collectors.set(connection.id,{connection,grace,createdAt});
    }
  }
  const [financial,quotas,renewals] = await Promise.all([
    financialAttention(db,collectors,now,cap + 1,options.scope),
    quotaAttention(db,collectors,options.windows,now,options.scope),
    options.readRenewals ? options.readRenewals(cap) : options.scope ? {items:[],more:false,unavailable:false}
      : renewalAttention(db,now.slice(0,10),through,cap + 1).then(items=>({items,more:false,unavailable:false}))
  ]);
  const collection = [...collectors.values()].map(collector => collectAttention(collector,time,options.scope)).filter(item => item !== null);
  const candidates: Candidate[] = [...collection,...financial,...quotas,...renewals.items];
  candidates.sort((a,b) => compare(a.severity,b.severity) || priority(a,tomorrow) - priority(b,tomorrow) ||
    (a.category === 'renewal' ? compare(a.at!,b.at!) : compare(b.sortAt ?? b.at ?? '',a.sortAt ?? a.at ?? '')) || compare(a.id,b.id));
  const items = await Promise.all(candidates.slice(0,cap).map(async ({sortAt: _sortAt,...item}) =>
    item.category === 'quota' ? {...item,id:'quota:' + await digestToken(item.id)} : item));
  return {items,more:candidates.length > cap || renewals.more,...(renewals.unavailable && {unavailable:true as const})};
}
