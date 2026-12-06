import {
  discoverConnectionCapabilities, findProvider, ProviderError, syncProviderPage, type CollectionPage, type ProviderObservation
} from '../../../../../packages/providers/src/index.ts';
import { anthropicAnalyticsCostRef, fastlyProductRegionCost, mapCostRecords, mapNovitaWithdrawals } from '../../../../../packages/providers/src/cost-mapping.ts';
import { collectCloudflareHistoricalBillingPage } from '../../../../../packages/providers/cloudflare/adapter.ts';
import { cloudflareWorkersPaidMeters } from '../../../../../packages/providers/cloudflare/workers-paid-meters.ts';
import { previousUtcDay, previousUtcMonth, utcCalendarMonth, type CollectionSource } from '../../../../../packages/plugin-sdk/src/index.ts';
import { activeCloudflareDailyMeterObservationFor, cloudflareDailyMeterBlockWrites } from './cloudflare-meter-revisions.ts';
import { mapProviderQuotaWindows, retiredProviderQuotaMetrics } from '../../../../../packages/providers/src/quota-mapping.ts';
import { outboundProviders, ReauthorizationRequired } from './outbound-providers.ts';
import { decryptCredentials } from '../../../../../packages/core/src/security.ts';
import { balanceAlertWrites } from './balance-rules.ts';
import { thresholdAlertWrites } from './alert-thresholds.ts';
import { drainNotificationOutbox } from './notifications.ts';
import { claimContractReminderScan, queueContractReminders } from './contract-reminders.ts';
import { loadScheduledReport } from './scheduled-report-data.ts';
import { buildScheduledReportWindow, deferScheduledReportFailure, enqueueScheduledReport, rescheduleInvalidScheduledReport,
  scheduledReportDueQuery, type ScheduledReportDue } from './scheduled-reports.ts';
import { reserveQueueOperations, reservedQueueOperations } from './collection-operations.ts';
import { getBackfill, historyDate, nextHistoryDate } from './history.ts';
import { ociCostDetailReceiptWrites } from './oci-cost-detail-receipts.ts';
import { moonshotBillingWrites } from './moonshot-wallet-receipts.ts';
import { moonshotAdminWalletMetric } from './moonshot-wallet-visibility.ts';
import { moonshotCollectionBudgetJoin, reconcileMoonshotBudget, type MoonshotBudgetRule } from './moonshot-budget-alerts.ts';
import { aimlapiCostAnomalyPendingWrites, discardAimlapiCostAnomalyPending,loadAimlapiCostIncidentAssessment } from './aimlapi-cost-anomaly-tracking.ts';
import { captureAimlapiForecast } from './aimlapi-cost-forecast.ts';
import { aimlapiModelCostDayWrites } from './aimlapi-model-cost-days.ts';
import { aimlapiWalletForecastWrites } from './aimlapi-wallet-receipts.ts';
import { openaiCostAbsenceWrites, stampOpenAICostReceipt } from './openai-cost-coverage.ts';
import { captureAnthropicForecast } from './anthropic-forecast-samples.ts';
import { captureOpenAIForecast } from './openai-forecast-samples.ts';
import { captureOciForecast } from './oci-forecast-samples.ts';
import { captureMoonshotForecast } from './moonshot-forecast-samples.ts';
import { captureOpenRouterForecast } from './openrouter-forecast-samples.ts';
import { loadOpenAICostIncidentAssessment, openAICostAnomalyPendingWrites } from './openai-cost-anomaly-tracking.ts';
import { openRouterActivityWrites } from './openrouter-activity-evidence.ts';
import { runOpenRouterCatalogMonitor } from './openrouter-catalog-prices.ts';
import { runAwsS3CatalogMonitor } from './aws-s3-catalog-monitor.ts';
import { loadOpenRouterCostIncidentAssessment } from './openrouter-cost-anomalies.ts';
import { openRouterCostAnomalyPendingWrites } from './openrouter-cost-anomaly-tracking.ts';
import { loadMoonshotCostIncidentAssessment } from './moonshot-cost-anomalies.ts';
import { activeGitHubPersonalDay, githubPersonalCoverageWrites } from './github-cost-coverage.ts';
import { githubOrganizationCoverageWrites } from './github-organization-cost-coverage.ts';
import { githubOrganizationBudgetRuleWrites, githubOrganizationBudgetScope } from './github-organization-budget.ts';
import { githubCostProductReceiptWrites } from './github-cost-product-receipts.ts';
import { githubPersonalCostAnomalyPendingWrites, isGitHubOrganizationAnomalyKey } from './github-personal-cost-anomaly-tracking.ts';
import { loadGitHubPersonalCostIncidentAssessment } from './github-personal-cost-anomalies.ts';
import { githubOrganizationCostAnomalyPendingWrites, loadGitHubOrganizationCostIncidentAssessment } from './github-organization-cost-anomaly-tracking.ts';
import { discardVercelCostAnomalyPending, loadVercelCostIncidentAssessment, vercelCostAnomalyPendingWrites } from './vercel-cost-anomaly-tracking.ts';
import { vercelDailyCostRecordWrites } from './vercel-cost-breakdown.ts';
import { activeVercelTeamObservation, vercelBillingDayMarkerWrites, vercelDailyChargeProvenanceWrites } from './vercel-billing-coverage.ts';
import { prepareCloudflareBillingReceipt, preparedCloudflareBillingReceiptWrites } from './cloudflare-cost-evidence.ts';
import { captureCloudflareForecast } from './cloudflare-forecast-samples.ts';
import { captureCloudflareNativeCycleForecast } from './cloudflare-native-cycle-forecast.ts';
import { captureGitHubForecast } from './github-forecast-samples.ts';
import { reconcileVercelBudget, vercelCollectionBudgetJoin } from './vercel-budget-alerts.ts';
import { captureVercelForecastSample } from './vercel-forecast-samples.ts';
import { cloudflareBudgetAlertWrites } from './cloudflare-budget-alerts.ts';
import { cloudflareWorkersAllowanceForecastWrites } from './cloudflare-workers-allowance-forecast.ts';
import { cloudflareCostAnomalyPendingWrites } from './cloudflare-cost-anomaly-tracking.ts';
import { loadCloudflareCostIncidentAssessment } from './cloudflare-cost-anomalies.ts';
import { claimCloudflareDailyBilling, cloudflareDailyBillingDate, finishCloudflareDailyBilling, type CloudflareDailyBillingRun } from './cloudflare-daily-billing.ts';
import { cloudflareOmissionRecords, costRecordWrites, retireFalInvoiceCharges } from './cost-records.ts';
import { activePosthogInvoiceMetric, posthogInvoiceMetric, posthogInvoiceNotVoided, posthogInvoiceScope,
  posthogSnapshotCommit, posthogVoidInvoiceWrites
} from './posthog-invoice-voids.ts';
import {
  applyCostAnomalyAssessment, costAnomalyPendingQuery, costAnomalyPendingWrite, discardCostAnomalyPending, discardOciCostAnomalyPending,
  recoverAimlapiModelIncidents,
  ociCostAnomalyPendingWrite, ociEmptyCostAnomalyWrite, type CostAnomalyPending
} from './cost-anomaly-incidents.ts';
import { loadCurrentCostAnomalies } from './cost-anomalies.ts';
import { loadOciCostIncidentAssessment } from './oci-cost-anomalies.ts';
import { capabilityWrite, mergeCollectionSources } from './capabilities.ts';
import { quotaWindowWrites, retireMissingQuotaScopes, retireQuotaWindows, retireScopedQuotaWindows } from './quota-windows.ts';
import { allowanceForecastProviders, allowanceSampleWrites } from './allowance-forecasts.ts';
import { neonFreeComputeWrites } from './neon-free-compute-store.ts';
import { neonFreeStorageWrites } from './neon-free-storage-store.ts';
import { matmulEmptyDayWrites } from './balance-forecasts.ts';
import { accountResourceBatch, accountResourceCollection, collectAccountSnapshot, completedInventoryWrites, inventoryCursorPrefix, scopedMetricRefreshWrites } from './account-resources.ts';
import { workspaceInvitationCleanup } from './workspace-invitations.ts';
import { expireMemberReauth } from './workspace-member-reauth.ts';
import { expireMcpConsents, hasOAuthStorage } from './workspace-mcp-issuers.ts';
import { expireMemberPasskeyChallenges, expirePasskeyAuditEvents } from './member-passkey-store.ts';
import { workspaceRecoveryCleanup } from './workspace-passkey-recovery.ts';
import { installationTransferCleanup } from './workspace-installation-transfer.ts';

const leaseMilliseconds = 60 * 60 * 1000;
const manualCooldown = 5 * 60 * 1000;
const scheduledReportCollectionLimit = 6;
const processingSeconds = 60;
const extendedProcessingProviders = "'aimlapi','aircloud','atlas_cloud','betterstack','brightdata','dataforseo','deepseek','dnsimple','dynadot','fal','gitlab','hanzo','heroku','leaseweb','matmul_cloud','mistral','novita','mailtrap','posthog','railway','sendgrid','sentry','sumologic','venice'";
export const collectionRetrySeconds = 90;

export interface CollectionJob {
  connectionId: string;
  generation: number;
  leaseToken: string;
  observedAt: string;
  historyDate?: string;
}
interface CollectionTarget {
  providerId: string;
  encrypted: string;
  cursor: string | null;
  scanStartedAt: string | null;
  lastError: string | null;
  sources: string | null;
  inventoryAt: string | null;
  retryCount: number;
  cloudflareDailyBilling: number;
  aimlapiAnomalySelected: number;
  moonshotBudgetRule: string | null;
  vercelBudgetRevision: string | null;
  vercelBudgetThreshold: string | null;
}
type EnqueueResult = 'queued' | 'unavailable' | 'budget';
const providerFailure = (cause: unknown) => cause instanceof ProviderError ? cause.code : 'upstream_error';
const transientErrors = new Set(['rate_limited','timeout','upstream_error','collection_failed']);
function retryDelay(previous: number,error: string | null,retryAt = 0) {
  if (!retryAt && (!error || !transientErrors.has(error))) return {notBefore:0,count:0};
  const count = Math.min(previous + 1,6);
  const base = 30_000 * 2 ** (count - 1);
  return {notBefore:Math.max(retryAt,Date.now() + base + Math.floor(Math.random() * base / 4)),count};
}

function cloudflareR2SourceRetries(previous: string | null, now: number) {
  const sources = previous ? JSON.parse(previous) as CollectionSource[] : [];
  return Object.fromEntries(sources.flatMap(({id,error,retryAt}) =>
    (id === 'r2-storage' || id === 'r2-bandwidth') && error === 'rate_limited' &&
    typeof retryAt === 'number' && Number.isSafeInteger(retryAt) && retryAt > now ? [[id,retryAt]] : []));
}

export async function enqueueConnection(env: Env, connectionId: string, manual = false): Promise<EnqueueResult> {
  const now = Date.now();
  const leaseToken = crypto.randomUUID();
  const target = await env.DB.prepare(`
    UPDATE connections SET lease_token = ?, lease_until = ?, last_attempt_at = ?, processing_until = NULL
    WHERE id = ? AND status <> 'paused' AND (lease_until IS NULL OR lease_until <= ?) AND retry_not_before <= ?
      AND ((? = 0 AND (due_at <= ? OR EXISTS (
        SELECT 1 FROM connection_backfills WHERE connection_id = connections.id AND status = 'pending'
      ))) OR (? = 1 AND (last_attempt_at IS NULL OR last_attempt_at <= ?)))
    RETURNING generation, CASE WHEN ? = 0 THEN (
      SELECT next_date FROM connection_backfills WHERE connection_id = connections.id AND status = 'pending'
        AND (connections.due_at > ? OR (connections.provider_id = 'openai'
          AND connections.collection_cursor IS NULL AND after_resource IS NOT NULL))
    ) END AS historyDate
  `).bind(leaseToken, now + leaseMilliseconds, now, connectionId, now, now, manual ? 1 : 0, now, manual ? 1 : 0,
    now - manualCooldown, manual ? 1 : 0, now).first<{ generation: number; historyDate: string | null }>();
  if (!target) return 'unavailable';
  const observedAt = new Date(now).toISOString();
  try {
    const reserved = await reserveQueueOperations(env.DB, observedAt.slice(0, 10));
    if (!reserved) {
      await releaseLease(env.DB, connectionId, leaseToken);
      return 'budget';
    }

    await env.COLLECT_QUEUE.send({
      connectionId,generation:target.generation,leaseToken,observedAt,
      ...(target.historyDate ? {historyDate:target.historyDate} : {})
    } satisfies CollectionJob);
    return 'queued';
  } catch {
    await releaseLease(env.DB, connectionId, leaseToken);
    return 'unavailable';
  }
}

function releaseLease(db: D1Database, connectionId: string, leaseToken: string) {
  return db.prepare('UPDATE connections SET lease_token = NULL, lease_until = NULL WHERE id = ? AND lease_token = ?')
    .bind(connectionId, leaseToken).run();
}

export async function runScheduler(env: Env): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare(`
    SELECT id FROM connections
    WHERE status <> 'paused' AND (due_at <= ? OR EXISTS (
      SELECT 1 FROM connection_backfills WHERE connection_id = connections.id AND status = 'pending'
    )) AND (lease_until IS NULL OR lease_until <= ?) AND retry_not_before <= ?
      AND EXISTS (
        SELECT 1 FROM queue_budget_settings s LEFT JOIN queue_budget b ON b.day = ?
        WHERE s.id = 1 AND s.daily_limit >= COALESCE(b.reserved_operations, 0) + ?
      )
    ORDER BY due_at > ?, due_at, id LIMIT 10
  `).bind(now, now, now, new Date(now).toISOString().slice(0, 10), reservedQueueOperations, now).all<{ id: string }>();
  for (const { id } of results) {
    if (await enqueueConnection(env, id) === 'budget') break;
  }
  const scheduledAt = new Date(now);
  const housekeeping = await env.DB.batch<CostAnomalyPending | ScheduledReportDue>([
    env.DB.prepare('DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at <= ? LIMIT 20)').bind(now),
    env.DB.prepare('DELETE FROM login_attempts WHERE key IN (SELECT key FROM login_attempts WHERE window_start < ? LIMIT 20)').bind(Math.floor(now / 1000) - 3600),
    costAnomalyPendingQuery(env.DB,scheduledAt),
    claimContractReminderScan(env.DB, now),
    scheduledReportDueQuery(env.DB, now),
    env.DB.prepare(`DELETE FROM workspace_member_sessions WHERE token_hash IN (
      SELECT token_hash FROM workspace_member_sessions WHERE expires_at<=? LIMIT 20)`).bind(now),
    ...workspaceInvitationCleanup(env.DB,now),
    expireMemberReauth(env.DB,now),
    ...(hasOAuthStorage(env) ? [expireMcpConsents(env.DB,now)] : []),
    expireMemberPasskeyChallenges(env.DB,now),
    expirePasskeyAuditEvents(env.DB,now),
    ...workspaceRecoveryCleanup(env.DB,now),
    ...installationTransferCleanup(env.DB,now)
  ]);
  if (housekeeping[3]?.results?.length) {
    try {
      await queueContractReminders(env.DB, now);
    } catch {
      console.warn('contract_reminder_scan_failed');
    }
  }
  // Leave room for collection queue failures and lease releases in a busy cron invocation.
  const anomaly = housekeeping[2]?.results?.[0];
  const pending = anomaly && 'provider' in anomaly ? anomaly : undefined;
  const digest = housekeeping[4]?.results?.[0];
  const dueReport = digest && 'cadence' in digest && !pending ? digest : undefined;
  // Keep capacity for the digest's bounded billing reads and failed queue sends.
  const scheduledReport = results.length <= scheduledReportCollectionLimit ? dueReport : undefined;
  await drainNotificationOutbox(env, results.length >= 9 || (pending && pending.provider !== 'anthropic') || dueReport ? 1 : 3);
  if (scheduledReport) {
    try {
      const window = buildScheduledReportWindow(scheduledReport, now);
      if (window) {
        const report = await loadScheduledReport(env.DB, window, scheduledReport.severity, now, scheduledReport.cadence);
        await enqueueScheduledReport(env.DB, scheduledReport, window, JSON.stringify(report), now);
      } else {
        await rescheduleInvalidScheduledReport(env.DB, scheduledReport, now);
      }
    } catch {
      console.warn('scheduled_report_generation_failed');
      await deferScheduledReportFailure(env.DB, scheduledReport, now)
        .catch(() => console.warn('scheduled_report_deferral_failed'));
    }
  }
  if (pending) {
    try {
      // Each provider's pending proof identifies the precise eligible charge date and receipt.
      const assessedAt = scheduledAt.toISOString();
      if (pending.provider === 'oci') {
        const result = await loadOciCostIncidentAssessment(env.DB,pending);
        if (result) await applyCostAnomalyAssessment(env.DB,pending,result.account,{assessedAt,dimensions:result.dimensions});
        else await discardOciCostAnomalyPending(env.DB,pending);
      } else if (pending.provider === 'cloudflare') {
        const report = await loadCloudflareCostIncidentAssessment(env.DB,pending);
        if (report) await applyCostAnomalyAssessment(env.DB,pending,report.account,
          {assessedAt,cloudflareProducts:report.products,cloudflareZones:report.zones});
        else await discardCostAnomalyPending(env.DB,pending);
      } else if (pending.provider === 'openrouter') {
        const report = await loadOpenRouterCostIncidentAssessment(env.DB,pending);
        if (report) await applyCostAnomalyAssessment(env.DB,pending,report.account,{assessedAt,openRouterEvidence:report});
        else await discardCostAnomalyPending(env.DB,pending);
      } else if (pending.provider === 'moonshot') {
        const report = await loadMoonshotCostIncidentAssessment(env.DB,pending,scheduledAt);
        if (report) await applyCostAnomalyAssessment(env.DB,pending,report.account,{assessedAt,moonshotEvidence:report});
        else await discardCostAnomalyPending(env.DB,pending);
      } else if (pending.provider === 'github') {
        const loadAssessment = isGitHubOrganizationAnomalyKey(pending.sourceRecordKey)
          ? loadGitHubOrganizationCostIncidentAssessment : loadGitHubPersonalCostIncidentAssessment;
        const report = await loadAssessment(env.DB,pending,scheduledAt);
        if (report) await applyCostAnomalyAssessment(env.DB,pending,report.account,{assessedAt,githubEvidence:report});
        else await discardCostAnomalyPending(env.DB,pending);
      } else if (pending.provider === 'aimlapi') {
        const report = await loadAimlapiCostIncidentAssessment(env.DB,pending,new Date());
        if (report?.account) await applyCostAnomalyAssessment(env.DB,pending,report.account,
          {assessedAt:new Date().toISOString(),aimlapiEvidence:report});
        else if (report && !await recoverAimlapiModelIncidents(env.DB,pending,report,new Date().toISOString()))
          await discardAimlapiCostAnomalyPending(env.DB,pending,report.proof);
      } else if (pending.provider === 'vercel') {
        const report = await loadVercelCostIncidentAssessment(env.DB,pending,scheduledAt);
        if (report?.account) await applyCostAnomalyAssessment(env.DB,pending,report.account,{assessedAt,vercelEvidence:report});
        else if (report) await discardVercelCostAnomalyPending(env.DB,pending,report.proof);
      } else if (pending.provider === 'openai') {
        const report = await loadOpenAICostIncidentAssessment(env.DB,pending,scheduledAt);
        if (report) await applyCostAnomalyAssessment(env.DB,pending,report.account,{assessedAt,openAIEvidence:report});
        else await discardCostAnomalyPending(env.DB,pending);
      } else {
        const report = await loadCurrentCostAnomalies(env.DB,scheduledAt,pending.observedThrough);
        if (report.state === 'assessed' && report.connectionId === pending.connectionId) {
          await applyCostAnomalyAssessment(env.DB,pending,report.assessment,{assessedAt});
        }
      }
    } catch {
      console.warn('cost_anomaly_evaluation_failed');
    }
  }
  if (results.length < 9 && !pending && !dueReport) {
    const openRouterUsedSlot = await runOpenRouterCatalogMonitor(env.DB).catch(() => {
      console.warn('openrouter_catalog_monitor_failed');
      return true;
    });
    if (!openRouterUsedSlot && scheduledAt.getUTCMinutes() < 10) {
      await runAwsS3CatalogMonitor(env.DB).catch(() => console.warn('aws_s3_catalog_monitor_failed'));
    }
  }
}

const metricColumns = [
  'connection_id', 'resource_id', 'metric_id', 'kind', 'value', 'unit', 'currency', 'source', 'quality', 'coverage',
  'completeness', 'observed_at', 'period_start', 'period_end', 'provider_updated_at', 'reset_at', 'reported_date'
];
const metricKey = ['connection_id', 'resource_id', 'metric_id', 'currency'];
const sameMetric = metricKey.map((column) => `p.${column} = s.${column}`).join(' AND ');
const metricPayloadMatch = metricColumns.filter((column) => !metricKey.includes(column) && column !== 'observed_at')
  .map((column) => `p.${column} IS s.${column}`).join(' AND ');
// These charts verify the matching ledger receipt, including when an unchanged source is read again.
const ledgerRevision = `(s.metric_id GLOB 'openrouter.daily_*' OR s.metric_id IN ('aircloud.daily_cost','aircloud.daily_billable_seconds','aircloud.daily_usage_records',
  'atlas_cloud.daily_model_cost','brightdata.daily_cost','brightdata.daily_product_cost','fastly.invoiced_amount','${fastlyProductRegionCost}')
  OR (s.metric_id IN ('github.daily_metered_cost','github.daily_net_cost') AND s.resource_id GLOB 'organization-id/*')
  OR s.metric_id GLOB 'novita.invoice_*')`;
const repeatableInvoice = `p.metric_id IN ('ionos_cloud.invoice_total','leaseweb.invoice_total','leaseweb.invoice_subtotal','leaseweb.invoice_tax',
  'linode.invoice_total','linode.invoice_subtotal','linode.invoice_tax','vultr.invoice_total')`;
const inputMetric = `
  SELECT c.id, ${metricColumns.slice(1).map((_, index) => `entry.value ->> '$[${index}]'`).join(', ')}
  FROM connections c CROSS JOIN json_each(?) entry
  WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
`;

const posthogMetricInput = `${inputMetric}
  AND (NOT (${posthogInvoiceMetric("entry.value ->> '$[1]'")})
    OR ${posthogInvoiceNotVoided('?', "entry.value ->> '$[0]'")})`;

// Kimi binds its wallet receipt and payer checkpoint to a strictly newer snapshot.
const incomingObservedAt = `(entry.value ->> '$[${metricColumns.indexOf('observed_at') - 1}]')`;
const snapshotInputMetric = (input = inputMetric) => `${input}
  AND (c.provider_id <> 'moonshot' OR (entry.value ->> '$[1]') <> '${moonshotAdminWalletMetric}' OR (
    (c.last_collected_at IS NULL OR c.last_collected_at < ${incomingObservedAt})
    AND NOT EXISTS (SELECT 1 FROM metric_current wallet WHERE wallet.connection_id = c.id
      AND wallet.resource_id = (entry.value ->> '$[0]') AND wallet.metric_id = '${moonshotAdminWalletMetric}'
      AND wallet.observed_at >= ${incomingObservedAt})
  ))`;

// The write to history runs before the current row is replaced. Active costs keep
// their observation timestamps because project allocation rules can change during a billing period.
const compactableSnapshot = `(
  ${repeatableInvoice}
  OR p.kind IN ('gauge', 'balance', 'limit')
  OR (p.kind = 'period_total' AND (p.period_start < p.period_end OR p.reset_at > p.observed_at))
  OR (p.kind = 'cost' AND p.period_start < p.period_end AND p.period_end <= p.observed_at)
)`;

const insertObservation = (input: string) => `
  WITH incoming (${metricColumns.join(', ')}) AS (${input}), latest AS (
    SELECT ${metricColumns.map((column) => 'm.' + column).join(', ')}
    FROM incoming JOIN metric_current m USING (${metricKey.join(', ')})
  )
  INSERT INTO observations (${metricColumns.join(', ')})
  SELECT s.* FROM incoming s
  WHERE ${ledgerRevision} OR NOT EXISTS (
    SELECT 1 FROM latest p
    WHERE ${sameMetric} AND (${repeatableInvoice} OR
      (p.observed_at < s.observed_at AND substr(p.observed_at, 1, 10) = substr(s.observed_at, 1, 10)))
      AND ${compactableSnapshot} AND ${metricPayloadMatch} AND ${activeGitHubPersonalDay('p')} AND ${activeVercelTeamObservation('p')}
      AND (p.period_end IS NULL OR p.period_end <= p.observed_at OR s.observed_at < p.period_end)
      AND (p.reset_at IS NULL OR p.reset_at <= p.observed_at OR s.observed_at < p.reset_at)
  )
  -- A late change can make a previously skipped current sample relevant to history.
  UNION ALL
  SELECT p.* FROM latest p JOIN incoming s ON ${sameMetric}
  WHERE p.observed_at > s.observed_at AND substr(p.observed_at, 1, 10) = substr(s.observed_at, 1, 10)
    AND ${compactableSnapshot} AND NOT (${metricPayloadMatch})
  ON CONFLICT DO NOTHING
`;

function insertArchived(guard = '', input = inputMetric) {
  return `
  WITH incoming (${metricColumns.join(', ')}) AS (${input} ${guard})
  INSERT INTO observations (${metricColumns.join(', ')})
  SELECT s.* FROM incoming s WHERE ${ledgerRevision} OR NOT EXISTS (
    SELECT 1 FROM observations p
    WHERE p.rowid = (
      SELECT p.rowid FROM observations p WHERE ${sameMetric}
        AND p.period_start IS s.period_start AND p.period_end IS s.period_end AND p.reported_date IS s.reported_date
      ORDER BY p.observed_at DESC LIMIT 1
    ) AND ${metricPayloadMatch} AND ${activeGitHubPersonalDay('p')} AND ${activeVercelTeamObservation('p')}
      AND ${activeCloudflareDailyMeterObservationFor('p')}
  )
  ON CONFLICT DO NOTHING
`;
}
const insertBackfillHistory = insertArchived(`AND EXISTS (
  SELECT 1 FROM connection_backfills h WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?
)`);

const upsertMetric = (input: string) => `
  INSERT INTO metric_current (${metricColumns.join(', ')}) ${input}
  ON CONFLICT (${metricKey.join(', ')}) DO UPDATE SET
    kind = excluded.kind, value = excluded.value, unit = excluded.unit,
    observed_at = excluded.observed_at, quality = excluded.quality,
    coverage = excluded.coverage, completeness = excluded.completeness, source = excluded.source,
    period_start = excluded.period_start, period_end = excluded.period_end, reported_date = excluded.reported_date,
    provider_updated_at = excluded.provider_updated_at, reset_at = excluded.reset_at
  WHERE excluded.observed_at > metric_current.observed_at
    OR (excluded.observed_at = metric_current.observed_at
      AND (excluded.metric_id <> '${moonshotAdminWalletMetric}' OR NOT EXISTS (
        SELECT 1 FROM connections c WHERE c.id = excluded.connection_id AND c.provider_id = 'moonshot'))
      AND COALESCE(excluded.period_end, '') >= COALESCE(metric_current.period_end, ''))
`;

function metricWriteSql(input: string) {
  const snapshot = snapshotInputMetric(input);
  return {
    snapshot:insertObservation(snapshot),series:insertArchived('',snapshot),archive:insertArchived('',input),
    current:upsertMetric(snapshot)
  };
}
const metricWrites = metricWriteSql(inputMetric);
const posthogMetricWrites = metricWriteSql(posthogMetricInput);

// D1 limits each bound string to 2,000,000 bytes. Count serialized UTF-8, including JSON delimiters.
function* jsonBatches<T>(rows: readonly T[], encode: (row: T) => unknown, maxRows = Infinity) {
  const encoder = new TextEncoder();
  let entries: string[] = [];
  let bytes = 2;
  for (const row of rows) {
    const entry = JSON.stringify(encode(row));
    const size = encoder.encode(entry).byteLength;
    if (entries.length && (entries.length >= maxRows || bytes + 1 + size > 1_900_000)) {
      yield '[' + entries.join(',') + ']';
      entries = [];
      bytes = 2;
    }
    bytes += size + (entries.length ? 1 : 0);
    entries.push(entry);
  }
  if (entries.length) yield '[' + entries.join(',') + ']';
}

const receiptStampedReports = new Set(['serpex','firecrawl','searchapi','serpapi','scraperapi','scrapingant','scrapingbee','compute_network','getblock','tavily','bannerbear','bitly','pdfshift','browserstack','pagerduty','saucelabs','aimlapi','aircloud','algolia','apify','atlas_cloud','betterstack','bird','brevo','brightdata','bulksms','circleci','civo','cloudconvert','convertapi','dataforseo','deepseek','dnsimple','dynadot','elevenlabs','fal','gandi','hanzo','moonshot','nanogpt','postmark','resend','segment','siliconflow','sumologic',
  'gitlab','heroku','hetzner','hostinger','hyperstack','ionos_cloud','leaseweb','mailersend','mailgun','mailjet','mailtrap','matmul_cloud','mistral','namesilo','northflank','novita','pdfco','railway','runpod','sendgrid','sentry',
  'openrouter','plivo','supabase','telnyx','turso','twilio','upcloud','venice']);

function observeAtReceipt(page: CollectionPage, observedAt: string): CollectionPage {
  return {...page,observations:page.observations.map(point => ({...point,observedAt})),
    ...(page.withdrawnCosts ? {withdrawnCosts:page.withdrawnCosts.map(cost => ({...cost,observedAt}))} : {})};
}

function withdrawInvoiceCosts(db: D1Database, job: CollectionJob, page: CollectionPage) {
  const withdrawals = (page.withdrawnCosts ?? []).filter(cost => cost.metricId === 'leaseweb.invoice_total');
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = r.connection_id AND h.status = 'pending' AND h.next_date = ?)` : '';
  return [...jsonBatches(withdrawals,cost => [JSON.stringify([cost.metricId,cost.resourceId]),cost.observedAt])].map(payload =>
    db.prepare(`WITH withdrawn AS (SELECT value ->> '$[0]' AS record_key,value ->> '$[1]' AS received_at FROM json_each(?))
      UPDATE cost_records AS r SET billed_cost = NULL,reported_cost = NULL,source_revision = NULL,
        mapping_version = 'leaseweb/cancelled_invoice',
        observed_at = (SELECT max(received_at) FROM withdrawn w WHERE w.record_key = r.source_record_key)
      WHERE r.connection_id = ? AND r.metric_id = 'leaseweb.invoice_total'
        AND EXISTS (SELECT 1 FROM withdrawn w WHERE w.record_key = r.source_record_key AND w.received_at >= r.observed_at)
        AND EXISTS (SELECT 1 FROM connections c WHERE c.id = r.connection_id AND c.provider_id = 'leaseweb'
          AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused') ${historyGuard}`)
      .bind(payload,job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : [])));
}

function persistMetrics(db: D1Database, job: CollectionJob, points: readonly ProviderObservation[],
  mode: 'snapshot' | 'series' | 'archive' = 'snapshot', posthogAccountKey?: string) {
  const statements: D1PreparedStatement[] = [];
  const queries = posthogAccountKey ? posthogMetricWrites : metricWrites;
  const guard = posthogAccountKey ? [posthogAccountKey] : [];
  const batches = jsonBatches(points,point => [
    point.resourceId,point.metricId,point.kind,point.value,point.unit,point.currency ?? '',
    point.source,point.quality,point.coverage,point.completeness,point.observedAt,point.periodStart ?? null,
    point.periodEnd ?? null,point.providerUpdatedAt ?? null,point.resetAt ?? null,point.reportedDate ?? null
  ],points[0]?.metricId.startsWith('dataforseo.') ? 256 : 64);
  for (const encoded of batches) {
    const args = [encoded,job.connectionId,job.generation,job.leaseToken] as const;
    if (job.historyDate) statements.push(db.prepare(insertBackfillHistory).bind(...args,job.historyDate));
    else statements.push(db.prepare(queries[mode]).bind(...args,...guard));
    if (mode !== 'archive') statements.push(db.prepare(queries.current).bind(...args,...guard));
  }
  return statements;
}

function isJob(value: unknown): value is CollectionJob {
  if (!value || typeof value !== 'object') return false;
  const job = value as Partial<CollectionJob>;
  return typeof job.connectionId === 'string' && typeof job.generation === 'number' &&
    typeof job.leaseToken === 'string' && typeof job.observedAt === 'string' &&
    Number.isFinite(Date.parse(job.observedAt)) && (job.historyDate === undefined || historyDate(job.historyDate));
}

function hasEmptyOciAccountReport(page: CollectionPage, error: string | null | undefined = page.error): boolean {
  // A limited resource response can still carry a separately completed currency-only report.
  return page.observations.length === 0 && (error == null ||
    error === 'response_too_large' && page.refreshMetricIds?.includes('oci.daily_cost') === true);
}

const collectionClock = () => new Date().toISOString();

async function reconcileCollectedVercelBudget(db:D1Database,job:CollectionJob,target:CollectionTarget,page:CollectionPage,
  clock:()=>string) {
  if (!target.vercelBudgetRevision || !target.vercelBudgetThreshold ||
      !(page.observations.length || page.teamBillingScopeChange || page.vercelEmptyBillingDay)) return;
  // The ledger and collection status have committed. A later collection retries a failed derived assessment.
  await reconcileVercelBudget(db,job,{revision:target.vercelBudgetRevision,threshold:target.vercelBudgetThreshold},
    clock === collectionClock ? undefined : clock).catch(()=>console.warn('vercel_budget_reconciliation_failed'));
}

async function reconcileCollectedMoonshotBudget(db:D1Database,job:CollectionJob,target:CollectionTarget,
  evidenceWrites:D1PreparedStatement[],writes:D1PreparedStatement[],committed:D1Result[],clock:()=>string) {
  if (!target.moonshotBudgetRule || !evidenceWrites.some(write=>committed[writes.indexOf(write)]?.meta.changes)) return;
  // Only a winning payer change, charge or explicit empty response can trigger the derived calculation.
  const rule = JSON.parse(target.moonshotBudgetRule) as MoonshotBudgetRule;
  await reconcileMoonshotBudget(db,job,rule,clock===collectionClock ? undefined : clock)
    .catch(()=>console.warn('moonshot_budget_reconciliation_failed'));
}

async function runHistoryDay(env: Env, job: CollectionJob & { historyDate: string }, target: CollectionTarget, receiptClock: () => string) {
  const { DB } = env;
  const neon = target.providerId === 'neon';
  const history = await getBackfill(DB, job.connectionId,neon);
  if (!history || history.status !== 'pending' || history.nextDate !== job.historyDate) {
    await releaseLease(DB, job.connectionId, job.leaseToken);
    return;
  }
  const next = nextHistoryDate(job.historyDate,target.providerId);
  let status = next > history.endDate ? 'completed' : 'pending';
  let error: string | null = null;
  let retryAt: number | undefined;
  let afterResource: string | null = null;
  // Resume pre-upgrade Neon backfills from the start of the unfinished date to establish coverage.
  const historyCursor = neon && !history.neonDayCoverage ? null : history.afterResource;
  let neonDayCoverage = historyCursor ? history.neonDayCoverage ?? null : null;
  let neonCoverageMismatch = false;
  let planRestricted = false;
  let receivedAt = job.observedAt;
  let requestedAt = job.observedAt;
  let page: CollectionPage = {observations:[]};
  let cloudflareAccountId:string|undefined;
  try {
    const values = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, job.connectionId, target.encrypted);
    if (target.providerId === 'cloudflare') cloudflareAccountId = values.accountId;
    const outbound = outboundProviders.get(target.providerId);
    const resourceCollection = accountResourceCollection(target.providerId,values);
    if (outbound && values.transport === outbound.transport) {
      if (outbound.collectAuthenticatedHistory) {
        page = await outbound.collectAuthenticatedHistory(env,job.connectionId,target.encrypted,values,job.historyDate,job.observedAt,undefined,receiptClock,
          target.providerId==='bitly'?history.afterResource??undefined:undefined);
        if(target.providerId==='bitly'&&page.nextCursor){
          afterResource=page.nextCursor;
          status='pending';
        }
      } else if (outbound.collectHistory) {
        page = await outbound.collectHistory(values,job.historyDate,job.observedAt,undefined,receiptClock);
      } else throw new ProviderError('unsupported_cursor');
    } else if (resourceCollection) {
      const manifest = findProvider(target.providerId)!;
      const accountReports: CollectionPage | null = resourceCollection.account && !history.afterResource
        ? await resourceCollection.account(manifest,values,job.observedAt,{date:job.historyDate}).catch(cause => ({
          observations:[],error:providerFailure(cause),retryAt:cause instanceof ProviderError ? cause.retryAt : undefined
        })) : null;
      if (target.inventoryAt === null && !accountReports) throw new ProviderError(target.lastError === 'unauthorized' ? 'unauthorized' : 'upstream_error');
      if (target.inventoryAt !== null && resourceCollection.historyResources !== false) {
        const batch = await accountResourceBatch(DB,job.connectionId,resourceCollection,historyCursor,true);
        if (batch.entries.length) page = await resourceCollection.collect(manifest,values,batch.entries,job.observedAt,{date:job.historyDate,names:batch.names});
        afterResource = batch.after;
        if (afterResource) status = 'pending';
      }
      if (accountReports) {
        page = {...page,observations:[...accountReports.observations,...page.observations],
          sources:[...(accountReports.sources ?? []),...(page.sources ?? [])],error:page.error ?? accountReports.error,
          retryAt:Math.max(page.retryAt ?? 0,accountReports.retryAt ?? 0) || undefined};
      }
    } else {
      const receiptStamped = target.providerId === 'cloudflare' || receiptStampedReports.has(target.providerId);
      requestedAt = receiptStamped ? receiptClock() : job.observedAt;
      page = await syncProviderPage(target.providerId,values,{kind:'history',date:job.historyDate,
        observedAt:requestedAt,
        cursor:['aimlapi','bitly','mailtrap','namesilo','openai','sendgrid'].includes(target.providerId) ? history.afterResource ?? undefined : undefined,
        receivedAt:['anthropic','firecrawl','searchapi','aimlapi','algolia','brevo','bulksms','convertapi','dynadot','fastly','github','hanzo','mailtrap','moonshot','namesilo','nanogpt','postmark','resend','segment','sendgrid','saucelabs','pagerduty','bitly','pdfshift','tavily','vercel'].includes(target.providerId)
          ? receiptClock : undefined});
      if (['aimlapi','bitly','mailtrap','namesilo','openai','sendgrid'].includes(target.providerId)) {
        afterResource = page.nextCursor ?? null;
        if (afterResource) status = 'pending';
      }
      if (target.providerId === 'openai' && page.completedDailyCostWindow) {
        receivedAt = receiptClock();
        page = stampOpenAICostReceipt(page,receivedAt);
      } else if (receiptStamped) {
        receivedAt = receiptClock();
        if (!['firecrawl','searchapi','bitly','pdfshift','tavily','aimlapi','bulksms','convertapi','dynadot','mailtrap','namesilo','sendgrid'].includes(target.providerId)) page = observeAtReceipt(page,receivedAt);
      }
    }
    planRestricted = target.providerId !== 'dataforseo' && (page.sources?.some(source => source.restriction === 'plan_required') ?? false) &&
      (!['dnsimple','tavily'].includes(target.providerId) || !page.sources!.some(source => source.status !== 'unavailable'));
    error = planRestricted ? 'plan_required' : page.error ?? null;
    if (neon && error === null) {
      const consumption = page.sources?.find(source=>source.id==='consumption')?.status;
      const coverage = consumption === 'available' ? 'covered' : consumption === 'no_data' ? 'empty' : null;
      if (coverage && neonDayCoverage && coverage !== neonDayCoverage) {
        neonCoverageMismatch = true;
        error = 'upstream_error';
      } else if (coverage) neonDayCoverage = coverage;
    }
    const invalidAimlapiDay = target.providerId==='aimlapi' && page.aimlapiModelCostDay?.status==='invalid' &&
      page.sources?.every(source=>source.status==='unavailable');
    if (planRestricted || invalidAimlapiDay || neon && error ||
      target.providerId === 'openai' && (error === 'billing_limit' || error === 'unauthorized')) status = 'failed';
    retryAt = page.retryAt;
  } catch (cause) {
    error = cause instanceof ProviderError ? cause.code : 'collection_failed';
    retryAt = cause instanceof ProviderError ? cause.retryAt : undefined;
    if (cause instanceof ProviderError && cause.sources) {
      page = {observations:[],sources:cause.sources};
      if (target.providerId === 'dnsimple' && cause.httpStatus === 412 ||
        target.providerId==='tavily'&&cause.sources.length>0&&cause.sources.every(source=>source.restriction==='plan_required')) {
        error='plan_required';
      }
    }
    status = 'failed';
  }
  const openai = target.providerId === 'openai';
  const previousAttempts = openai && afterResource && afterResource !== history.afterResource ? 0 : target.retryCount;
  const retry = neonCoverageMismatch ? {notBefore:0,count:0} : retryDelay(previousAttempts,error,retryAt);
  const retrying = retry.count > 0 && retry.count <= 3;
  const recoveredDailySource = (target.providerId === 'cloudflare' || neon) && target.retryCount > 0 && error === null;
  if (retrying) {
    status = 'pending';
    if (!openai) afterResource = historyCursor;
    else afterResource ??= history.afterResource;
  } else if (retry.count > 0) status = 'failed';
  const lease = [job.connectionId,job.generation,job.leaseToken] as const;
  const records = await mapCostRecords(target.providerId,job.connectionId,page.observations);
  const organizationBudget = target.providerId === 'github' ? await githubOrganizationBudgetScope(page) : null;
  if (target.providerId === 'novita' && page.withdrawnCosts?.length) {
    records.push(...await mapNovitaWithdrawals(job.connectionId,page.withdrawnCosts));
  }
  const cloudflareReceipt = target.providerId === 'cloudflare'
    ? await prepareCloudflareBillingReceipt(job,page,records,receivedAt,cloudflareAccountId) : null;
  const moonshotEvidenceWrites:D1PreparedStatement[]|undefined = target.moonshotBudgetRule ? [] : undefined;
  const writes = [
    ...persistMetrics(DB,job,page.observations,'archive'),
    ...cloudflareDailyMeterBlockWrites(DB,job,page,receivedAt),
    ...(target.providerId === 'moonshot' ? await moonshotBillingWrites(DB,job,page,records,receivedAt,requestedAt,moonshotEvidenceWrites) :
      target.providerId === 'vercel' ? vercelDailyCostRecordWrites(DB,job,page,records) : costRecordWrites(DB,job,records)),
    ...(openai ? openaiCostAbsenceWrites(DB,job,page,records,receivedAt) : []),
    ...(target.providerId === 'openrouter' ? openRouterActivityWrites(DB,{...job,observedAt:receivedAt},page,records) : []),
    ...(target.providerId === 'aimlapi' && !history.afterResource
      ? await aimlapiModelCostDayWrites(DB,{...job,observedAt:receivedAt},page,records) : []),
    ...(target.providerId === 'github' ? await githubPersonalCoverageWrites(DB,job,page,records) : []),
    ...(target.providerId === 'github' ? await githubOrganizationCoverageWrites(DB,job,page,records) : []),
    ...githubOrganizationBudgetRuleWrites(DB,job,organizationBudget),
    ...(target.providerId === 'github' ? await githubCostProductReceiptWrites(DB,job,records,page.observations) : []),
    ...(target.providerId === 'vercel' ? [
      ...vercelDailyChargeProvenanceWrites(DB,job,page,records),...await vercelBillingDayMarkerWrites(DB,job,page)
    ] : []),
    ...preparedCloudflareBillingReceiptWrites(DB,job,cloudflareReceipt),
    ...await cloudflareBudgetAlertWrites(DB,job,cloudflareReceipt),
    ...(cloudflareReceipt ? cloudflareCostAnomalyPendingWrites(DB,job,receivedAt) : []),
    ...(target.providerId === 'oci' ? [
      ...ociCostDetailReceiptWrites(DB,job,records,page.observations),
      ...(hasEmptyOciAccountReport(page,error) ? [ociEmptyCostAnomalyWrite(DB,job)] : [])
    ] : []),
    ...(target.providerId === 'fal' ? await retireFalInvoiceCharges(DB,{...job,observedAt:receivedAt},page,
      utcCalendarMonth(job.historyDate+'T00:00:00.000Z')) : []),
    ...withdrawInvoiceCosts(DB,job,page),
    ...matmulEmptyDayWrites(DB,job,page),
    ...(page.observations.length || page.sources?.length
      ? [capabilityWrite(DB,job,discoverConnectionCapabilities(target.providerId,page,'history'))] : []),
    DB.prepare(`
      UPDATE connection_backfills SET next_date = ?, status = ?,
        last_error = CASE
          WHEN ? = 1 AND last_error IN ('rate_limited','upstream_error','timeout') THEN NULL
          WHEN ? = 1 AND ? IS NULL AND last_error IN ('rate_limited','upstream_error') THEN NULL
          ELSE COALESCE(?,last_error) END,
        after_resource = ?${neon ? ', neon_day_coverage = ?' : ''}
      WHERE connection_id = ? AND next_date = ? AND status = 'pending'
        AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
    `).bind(retrying || status === 'failed' || afterResource ? job.historyDate : next,status,
      recoveredDailySource ? 1 : 0,openai && history.afterResource ? 1 : 0,error,error,afterResource,
      ...(neon ? [status==='pending' && afterResource ? neonDayCoverage : null] : []),job.connectionId,job.historyDate,...lease),
    DB.prepare(`UPDATE connections SET lease_token = NULL, lease_until = NULL, retry_not_before = ?, retry_count = ?
      WHERE id = ? AND generation = ? AND lease_token = ?`).bind(retry.notBefore,retrying ? retry.count : 0,...lease)
  ];
  const committed = await DB.batch(writes);
  if (moonshotEvidenceWrites && committed.at(-1)?.meta.changes) {
    await reconcileCollectedMoonshotBudget(DB,job,target,moonshotEvidenceWrites,writes,committed,receiptClock);
  }
  if (target.providerId === 'vercel' && committed.at(-1)?.meta.changes) {
    await reconcileCollectedVercelBudget(DB,job,target,page,receiptClock);
  }
}

async function collectCloudflareDailyBilling(db: D1Database, completed: CollectionJob, credentials: Record<string,string>,
  receiptClock: () => string) {
  let run: CloudflareDailyBillingRun | null = null;
  try {
    run = await claimCloudflareDailyBilling(db,completed,Date.now());
    if (!run) return;
    const dayEnd = new Date(Date.parse(run.historyDate)+86_400_000).toISOString();
    const report = await collectCloudflareHistoricalBillingPage(findProvider('cloudflare')!,credentials,dayEnd,fetch);
    const receivedAt = receiptClock();
    const page = observeAtReceipt(report,receivedAt);
    const {connectionId,generation,leaseToken} = run;
    const lease = {connectionId,generation,leaseToken,observedAt:receivedAt};
    const records = await mapCostRecords('cloudflare',connectionId,page.observations);
    const receipt = await prepareCloudflareBillingReceipt(run,page,records,receivedAt,credentials.accountId);
    const committed = await db.batch([
      ...persistMetrics(db,lease,page.observations,'archive'),
      ...cloudflareDailyMeterBlockWrites(db,lease,page,receivedAt),
      ...costRecordWrites(db,lease,records),
      ...preparedCloudflareBillingReceiptWrites(db,run,receipt,true),
      ...await cloudflareBudgetAlertWrites(db,run,receipt,true),
      ...(!page.error ? cloudflareCostAnomalyPendingWrites(db,run,receivedAt,true) : []),
      ...finishCloudflareDailyBilling(db,run,receivedAt,Boolean(page.error))
    ]);
    if (!page.error && receipt && committed.at(-1)?.meta.changes) {
      await captureCloudflareForecast(db,{connectionId,generation},receipt,receiptClock===collectionClock ? undefined : receiptClock)
        .catch(()=>console.warn('cloudflare_forecast_capture_failed'));
      if (receipt.subscriptionScope && receipt.charges) {
        await captureCloudflareNativeCycleForecast(db,{connectionId,generation},new Date(receiptClock()))
          .catch(()=>console.warn('cloudflare_native_forecast_capture_failed'));
      }
    }
  } catch {
    // Billing-only errors leave the already committed connection status and schedule intact.
    if (run) {
      await db.batch(finishCloudflareDailyBilling(db,run,new Date().toISOString(),true))
        .catch(()=>console.warn('cloudflare_daily_billing_status_failed'));
    } else console.warn('cloudflare_daily_billing_claim_failed');
  }
}

export async function runCollection(env: Env, input: unknown, snapshotClock = collectionClock): Promise<void> {
  if (!isJob(input)) return;
  let job = input;
  const { DB } = env;
  const now = Date.now();
  const claim = await DB.prepare(`
    UPDATE connections SET processing_until = ? + CASE WHEN provider_id IN ('aimlapi','algolia','bannerbear','bitly','getblock','pdfshift','browserstack','cloudconvert','dynadot','namesilo','firecrawl','scraperapi','scrapingbee') THEN 120000 WHEN provider_id IN (${extendedProcessingProviders})
      THEN ${collectionRetrySeconds * 1000} ELSE ${processingSeconds * 1000} END
    WHERE id = ? AND generation = ? AND lease_token = ? AND lease_until > ?
      AND status <> 'paused' AND (processing_until IS NULL OR processing_until <= ?)
    RETURNING processing_until AS processingUntil
  `).bind(now, job.connectionId, job.generation, job.leaseToken, now, now).first<{processingUntil:number}>();
  if (!claim) return;

  const target = await DB.prepare(`
    SELECT c.provider_id AS providerId, k.encrypted, c.collection_cursor AS cursor,
      c.collection_started_at AS scanStartedAt, c.last_error AS lastError, c.collection_sources AS sources,
      c.resource_inventory_at AS inventoryAt, c.retry_count AS retryCount,
      CASE WHEN c.provider_id='aimlapi' AND c.collection_cursor IS NULL AND ?5 THEN
        EXISTS (SELECT 1 FROM cost_anomaly_notification_settings s WHERE s.id=1 AND s.aimlapi_connection_id=c.id)
        ELSE 0 END AS aimlapiAnomalySelected,
      CASE WHEN c.provider_id='cloudflare' AND ?4 IS NOT NULL THEN
        EXISTS (SELECT 1 FROM cost_anomaly_notification_settings s WHERE s.id=1 AND s.cloudflare_connection_id=c.id
          AND s.cloudflare_daily_billing_enabled=1)
        AND NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_run r WHERE r.id=1 AND r.charge_date>=?4)
        ELSE 0 END AS cloudflareDailyBilling, vb.revision AS vercelBudgetRevision, vb.threshold AS vercelBudgetThreshold,
      CASE WHEN mb.revision IS NOT NULL THEN json_object('revision',mb.revision,'threshold',mb.threshold,
        'currency',mb.currency,'sourceAccountKey',mb.source_account_key) END AS moonshotBudgetRule
    FROM connections c JOIN credentials k ON k.connection_id = c.id ${vercelCollectionBudgetJoin} ${moonshotCollectionBudgetJoin}
    WHERE c.id = ?1 AND c.generation = ?2 AND c.lease_token = ?3 AND c.status <> 'paused'
  `).bind(job.connectionId,job.generation,job.leaseToken,job.historyDate ? null : cloudflareDailyBillingDate(now),
    Number(job.historyDate===undefined)).first<CollectionTarget>();
  if (!target) return;
  if(target.providerId==='postmark'&&/^inventory:\d+$/.test(target.cursor??'')){
    target.cursor=null;
    target.scanStartedAt=null;
  }
  if (job.historyDate) {
    await runHistoryDay(env, { ...job, historyDate: job.historyDate },target,snapshotClock);
    return;
  }

  let scanStartedAt: string;
  let resourceCollection: ReturnType<typeof accountResourceCollection>;
  let page: CollectionPage;
  let dailyBillingCredentials: Record<string,string> | undefined;
  let posthogScope: Awaited<ReturnType<typeof posthogInvoiceScope>> | undefined;
  let posthogReceiptAt: string | undefined;
  try {
    const values = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, job.connectionId, target.encrypted);
    if (target.cloudflareDailyBilling) dailyBillingCredentials = values;
    if (target.providerId === 'posthog') posthogScope = await posthogInvoiceScope(values);
    const adapter = outboundProviders.get(target.providerId);
    resourceCollection = accountResourceCollection(target.providerId,values);
    // Free Tier always reports the live month, including when the queue delivered an older job.
    if (target.providerId === 'aws') job = {...job,observedAt:new Date(Date.now()).toISOString()};
    if (receiptStampedReports.has(target.providerId)) job = {...job,observedAt:snapshotClock()};
    scanStartedAt = target.scanStartedAt ?? job.observedAt;
    const receivedAt = receiptStampedReports.has(target.providerId) ||
      ['anthropic','bunny','digitalocean','fastly','linode','vultr'].includes(target.providerId) ? snapshotClock : undefined;
    page = adapter && values.transport === adapter.transport
      ? await adapter.collect(env, job.connectionId, target.encrypted, values, job.observedAt, undefined,
        target.providerId === 'github' ? snapshotClock : receivedAt,target.cursor??undefined)
      : resourceCollection ? await collectAccountSnapshot(DB,job.connectionId,resourceCollection,findProvider(target.providerId)!,values,
        target.providerId === 'dataforseo' ? scanStartedAt : job.observedAt,target.cursor,receivedAt,scanStartedAt)
      : await syncProviderPage(target.providerId,values,{kind:'snapshot',observedAt:job.observedAt,cursor:target.cursor ?? undefined,
        ...(target.providerId === 'cloudflare' && {sourceRetryAt:cloudflareR2SourceRetries(target.sources,now)}),
        receivedAt:['github','vercel','cloudflare'].includes(target.providerId) ? snapshotClock : receivedAt});
    if (posthogScope && !target.cursor && page.withdrawnCosts?.length) posthogReceiptAt = snapshotClock();
    if (target.providerId === 'openai' && page.completedDailyCostWindow) {
      job = {...job,observedAt:snapshotClock()};
      page = stampOpenAICostReceipt(page,job.observedAt);
    } else if (receivedAt) {
      // Source timestamps are validated at receipt. Store the completed snapshot as one observation for alerts and history.
      const observedAt = receivedAt();
      job = {...job,observedAt};
      // These reads preserve receipt times for independent sources.
      if (!['anthropic','serpex','firecrawl','searchapi','serpapi','scraperapi','scrapingant','scrapingbee','compute_network','getblock','tavily','bannerbear','bitly','pdfshift','browserstack','pagerduty','saucelabs','aimlapi','algolia','apify','bulksms','cloudconvert','convertapi','deepseek','dynadot','mailersend','mailtrap','namesilo','pdfco','segment','sendgrid','sentry','siliconflow','sumologic','venice'].includes(target.providerId)) page = observeAtReceipt(page,observedAt);
    }
    if (target.providerId === 'aws' && new Date(Date.now()).toISOString().slice(0,7) !== job.observedAt.slice(0,7)) {
      // A retry can read a single reporting month. Avoid publishing or retiring offers from a mixed report.
      throw new ProviderError('upstream_error',page.retryAt);
    }
    // PostHog's independent billing and usage reports can name the same product.
    if (target.cursor && page.resources?.length && target.providerId !== 'posthog') {
      const repeated = await DB.prepare(`
        SELECT 1 FROM collection_resources
        WHERE connection_id = ? AND seen_at >= ? AND resource_id IN (SELECT value FROM json_each(?))
        LIMIT 1
      `).bind(job.connectionId, scanStartedAt, JSON.stringify(page.resources.map(({ id }) => id))).first();
      if (repeated) throw new ProviderError('invalid_response');
    }
  } catch (cause) {
    const sourceEvidence = cause instanceof ProviderError ? cause.sources : undefined;
    const mistralPlanRequired = target.providerId === 'mistral' && cause instanceof ProviderError && cause.httpStatus === 402 &&
      sourceEvidence?.length === 2 && sourceEvidence.every(source=>source.restriction === 'plan_required');
    const code = mistralPlanRequired ? 'plan_required' : cause instanceof ProviderError ? cause.code : 'collection_failed';
    const retry = retryDelay(target.retryCount,code,cause instanceof ProviderError ? cause.retryAt : undefined);
    const retryingContinuation=['getblock','scraperapi'].includes(target.providerId)&&Boolean(target.cursor)&&retry.count>0&&retry.count<=3;
    const inventoryError = resourceCollection && (!target.cursor || target.cursor.startsWith(inventoryCursorPrefix)) && code === 'unauthorized';
    const sources = mergeCollectionSources(target.cursor ? target.sources : null,sourceEvidence,
      target.providerId === 'neon' ? 'consumption' : undefined);
    const capabilities = discoverConnectionCapabilities(target.providerId,{observations:[],sources:sourceEvidence});
    const posthogCommit = target.providerId === 'posthog' ? posthogSnapshotCommit(DB,job,claim.processingUntil) : undefined;
    if (posthogCommit) job = posthogCommit.job;
    await DB.batch([
      ...(posthogCommit ? [posthogCommit.begin] : []),
      ...(inventoryError || sourceEvidence?.length
        ? [capabilityWrite(DB,job,inventoryError ? {...capabilities,resources:'permission_required'} : capabilities)] : []),
      ...(retryingContinuation?[]:[DB.prepare(`
        INSERT INTO alerts (id, connection_id, kind, created_at)
        SELECT ?, id, 'connection_failed', ? FROM connections
        WHERE id = ? AND generation = ? AND lease_token = ?
        ON CONFLICT DO NOTHING
      `).bind(crypto.randomUUID(),job.observedAt,job.connectionId,job.generation,job.leaseToken)]),
      DB.prepare(`
        UPDATE connections SET status = ?, last_error = ?, due_at = ?, lease_token = NULL, lease_until = NULL,
          collection_cursor = ?, collection_started_at = ?, retry_not_before = ?, retry_count = ?,
          collection_sources = COALESCE(?,collection_sources)
        WHERE id = ? AND generation = ? AND lease_token = ?
      `).bind(cause instanceof ReauthorizationRequired ? 'paused' : retryingContinuation?'pending':'partial',
        retryingContinuation?target.lastError:code,retry.notBefore || Date.now() + 30 * 60 * 1000,
        retry.count && retry.count <= 3 ? target.cursor : null,retry.count && retry.count <= 3 ? target.scanStartedAt : null,
        retry.notBefore,retry.count,sources,job.connectionId,job.generation,job.leaseToken)
    ]);
    return;
  }

  const posthogCommit = posthogScope ? posthogSnapshotCommit(DB,job,claim.processingUntil) : undefined;
  if (posthogCommit) job = posthogCommit.job;
  const { observations, resources } = page;
  const archiveReceipt = target.providerId === 'cloudflare' &&
    (page.historicalObservations?.length || page.cloudflareDailyMeterBlock) ? snapshotClock() : undefined;
  const historyPoints = page.historicalObservations ?? [];
  const historicalObservations = archiveReceipt ? historyPoints.map(point => ({...point,observedAt:archiveReceipt})) : historyPoints;
  // Keep the provider's unlimited marker in the normalized quota instead of plotting it as a zero capacity.
  const normalizeUnlimited = ['turso','mailersend','moonshot','nanogpt','resend'].includes(target.providerId);
  const points = observations.filter(point=>point.quotaLimitKind!=='unlimited' ||
    (!normalizeUnlimited && !/^upstash\.(?:vector|search)_resource_/.test(point.metricId)));
  const completeSource = target.providerId === 'neon' ? 'consumption' : undefined;
  const sources = mergeCollectionSources(target.cursor ? target.sources : null,page.sources,completeSource);
  const openai = target.providerId === 'openai';
  const resumedError = openai && target.cursor && sources
    ? (JSON.parse(sources) as CollectionSource[]).find(source =>
      source.status === 'unavailable' && source.error && source.id !== '/v1/organization/spend_limit')?.error
    : target.cursor ? target.lastError : null;
  const partitionError = completeSource && sources
    ? (JSON.parse(sources) as CollectionSource[]).find(source=>source.id===completeSource)?.error : undefined;
  const error = page.error ?? resumedError ?? partitionError ?? null;
  const previousAttempts = openai && page.nextCursor && page.nextCursor !== target.cursor ? 0 : target.retryCount;
  const retry = retryDelay(previousAttempts,page.error ?? (page.sources?.some(source => source.error === 'rate_limited' && source.retryAt === undefined)
    ? 'rate_limited' : null),page.retryAt);
  const lease = [job.connectionId, job.generation, job.leaseToken] as const;
  if (['dataforseo','brevo','postmark'].includes(target.providerId) && retry.count > 0 && target.retryCount < 3 && !points.length) {
    // Keep the failed family (or account read) as the first item on retry.
    await DB.prepare(`UPDATE connections SET status = 'pending', due_at = ?, lease_token = NULL, lease_until = NULL,
      collection_sources = COALESCE(?,collection_sources), retry_not_before = ?, retry_count = ?
      WHERE id = ? AND generation = ? AND lease_token = ?`)
      .bind(retry.notBefore,sources,retry.notBefore,retry.count,...lease).run();
    return;
  }
  const retryCurrentPage = ['aimlapi','mailtrap','namesilo','sendgrid'].includes(target.providerId) && retry.count > 0 && target.retryCount < 3;
  const abandonOpenAICursor = openai && retry.count > 3;
  const nextCursor = retryCurrentPage ? target.cursor : abandonOpenAICursor ? undefined : page.nextCursor;
  // Cloudflare's closed-day quantities use the archive without changing compaction for live snapshots.
  const writes = posthogCommit ? [posthogCommit.begin] : [];
  if (posthogScope && posthogReceiptAt) {
    writes.push(...posthogVoidInvoiceWrites(DB,job,page,posthogScope,posthogReceiptAt));
  }
  const posthogAccountKey = posthogScope?.key;
  if (page.historicalObservations === undefined || target.providerId === 'cloudflare') {
    writes.push(...persistMetrics(DB,job,points,'snapshot',posthogAccountKey));
  } else {
    writes.push(...persistMetrics(DB,job,points.filter(point => !point.periodEnd),'snapshot',posthogAccountKey),
      ...persistMetrics(DB,job,points.filter(point => point.periodEnd),'series',posthogAccountKey));
  }
  writes.push(...persistMetrics(DB,job,historicalObservations,'archive',posthogAccountKey));
  if (target.providerId === 'neon') writes.push(...neonFreeComputeWrites(DB,job,scanStartedAt,page),...neonFreeStorageWrites(DB,job,scanStartedAt,page));
  if (archiveReceipt) writes.push(...cloudflareDailyMeterBlockWrites(DB,job,page,archiveReceipt));
  const costPoints = [...points,...historicalObservations,...(page.costObservations ?? [])];
  const records = await mapCostRecords(target.providerId,job.connectionId,costPoints);
  if (target.providerId === 'cloudflare' && page.cloudflareBillingOmissions) {
    records.push(...await cloudflareOmissionRecords(job.connectionId,job.observedAt,page));
  }
  const organizationBudget = target.providerId === 'github' ? await githubOrganizationBudgetScope(page) : null;
  if (target.providerId === 'novita' && page.withdrawnCosts?.length) {
    records.push(...await mapNovitaWithdrawals(job.connectionId,page.withdrawnCosts));
  }
  const quotas = mapProviderQuotaWindows(target.providerId,job.connectionId,observations);
  // Compare with the previous quota before a source's refreshed series retires that row.
  if (allowanceForecastProviders.some(provider=>provider === target.providerId)) writes.push(...allowanceSampleWrites(DB,job,quotas,observations));
  const retiredQuotas = retiredProviderQuotaMetrics(target.providerId,page.refreshMetricIds,quotas);
  // Preserve observations stamped by the provider reader before the completed queue receipt.
  const refreshJob = ['serpex','firecrawl','searchapi','serpapi','scraperapi','scrapingant','scrapingbee','compute_network','getblock','tavily','bannerbear','bitly','pdfshift','saucelabs','aimlapi','algolia','bulksms','cloudconvert','convertapi','deepseek','dynadot','mailtrap','namesilo','segment','sendgrid','sentry','sumologic'].includes(target.providerId) ? {...job,observedAt:scanStartedAt} : job;
  const scopedRefreshJob = target.providerId === 'cloudflare' && page.cloudflareWorkersAllowanceCheckedAt
    ? {...job,observedAt:page.cloudflareWorkersAllowanceCheckedAt} : refreshJob;
  const cloudflareCycleRefresh = (scope:NonNullable<CollectionPage['refreshResourceMetrics']>[number]) =>
    scope.resourceId === 'account/billing-period' || scope.resourceId.startsWith('account/billing-period/') ||
    scope.metricIds.some(id=>id.endsWith('_billed_usage_cost'));
  const scopedRefreshes = target.providerId === 'cloudflare'
    ? page.refreshResourceMetrics?.filter(scope => !cloudflareCycleRefresh(scope)) : page.refreshResourceMetrics;
  if (target.providerId === 'cloudflare') writes.push(...scopedMetricRefreshWrites(DB,job,
    page.refreshResourceMetrics?.filter(cloudflareCycleRefresh)));
  if (['bitly','hostinger','mailgun','resend','sumologic','tavily'].includes(target.providerId)) {
    const quotaRefreshJob=['bitly','tavily'].includes(target.providerId)?refreshJob:job;
    writes.push(...retireScopedQuotaWindows(DB,quotaRefreshJob,page.refreshResourceMetrics));
  }
  if (target.providerId==='sumologic') {
    const complete=['sumologic.active_monitors','sumologic.active_slos'].filter(id=>page.refreshMetricIds?.includes(id));
    writes.push(...retireMissingQuotaScopes(DB,job,complete,quotas));
  }
  if (target.providerId === 'moonshot') {
    const complete=page.refreshResourceMetrics?.flatMap(scope=>scope.resourceId==='project'&&scope.descendants
      ? scope.metricIds.filter(id=>/^moonshot\.project_(?:daily|monthly|total)_spend_limit$/.test(id)) : []) ?? [];
    writes.push(...retireMissingQuotaScopes(DB,job,complete,quotas));
  }
  if (target.providerId === 'pagerduty' && page.refreshMetricIds?.includes('pagerduty.allocated_seats')) {
    writes.push(...retireMissingQuotaScopes(DB,job,['pagerduty.allocated_seats'],quotas));
  }
  if (target.providerId === 'mailersend') {
    const complete = ['mailersend.cycle_usage','mailersend.resource_used']
      .filter(key=>page.refreshMetricIds?.includes(key));
    writes.push(...retireMissingQuotaScopes(DB,job,complete,quotas));
  }
  if (target.providerId === 'aimlapi') {
    const complete = page.refreshMetricIds?.filter(key=>/^aimlapi\.(?:daily|weekly|monthly|lifetime)_key_spending_limit$/.test(key)) ?? [];
    writes.push(...retireMissingQuotaScopes(DB,job,complete,quotas));
  }
  if (target.providerId === 'nanogpt') {
    const complete = page.refreshMetricIds?.filter(key=>key.startsWith('nanogpt.key_')) ?? [];
    writes.push(...retireMissingQuotaScopes(DB,job,complete,quotas));
  }
  if (target.providerId === 'posthog' && page.refreshMetricIds?.length) {
    const refreshed = new Set(page.refreshMetricIds);
    const complete: string[] = [];
    if (refreshed.has('posthog.native_product_usage') && refreshed.has('posthog.native_product_usage_limit')) {
      complete.push('posthog.native_product_usage');
    }
    const currentSpendWindow = observations.some(point => point.metricId.startsWith('posthog.current_period_spend') &&
      point.periodStart && point.periodEnd && point.periodStart <= job.observedAt && job.observedAt < point.periodEnd);
    if (currentSpendWindow && refreshed.has('posthog.product_spend') && refreshed.has('posthog.product_spend_limit')) {
      complete.push('posthog.product_spend');
    }
    writes.push(...retireMissingQuotaScopes(DB,job,complete,quotas));
  }
  if (target.providerId === 'cloudflare' && page.cloudflareWorkersAllowanceCheckedAt) {
    const refreshedLimits = new Set(page.refreshResourceMetrics?.flatMap(scope =>
      scope.resourceId === 'account' && scope.descendants ? scope.metricIds : []));
    const refreshedQuotas = cloudflareWorkersPaidMeters.filter(meter => refreshedLimits.has('cloudflare.' + meter.includedKey))
      .map(meter => 'cloudflare.' + meter.meteredKey);
    writes.push(...retireQuotaWindows(DB,scopedRefreshJob,refreshedQuotas,{cloudflareWorkersPaid:true}));
  }
  writes.push(...retireQuotaWindows(DB,job,retiredQuotas),...quotaWindowWrites(DB,job,quotas));
  if (target.providerId === 'cloudflare' && !target.cursor) {
    writes.push(...cloudflareWorkersAllowanceForecastWrites(DB,job,quotas,page.cloudflareWorkersAllowanceForecast));
  }
  const githubAnomalyWrites = page.completedDailyCostWindow?.accountReceipt?.billingAccountId.startsWith('organization-id/')
    ? githubOrganizationCostAnomalyPendingWrites : githubPersonalCostAnomalyPendingWrites;
  const moonshotEvidenceWrites:D1PreparedStatement[]|undefined = target.moonshotBudgetRule ? [] : undefined;
  writes.push(...(target.providerId === 'moonshot' ? await moonshotBillingWrites(DB,job,page,records,job.observedAt,scanStartedAt,moonshotEvidenceWrites) :
    target.providerId === 'vercel' ? vercelDailyCostRecordWrites(DB,job,page,records) : costRecordWrites(DB,job,records)),
    ...(target.providerId==='aimlapi' && !target.cursor ? [
      ...await aimlapiWalletForecastWrites(DB,job,page,records),
      ...await aimlapiModelCostDayWrites(DB,job,page,records),
      ...(target.aimlapiAnomalySelected ? aimlapiCostAnomalyPendingWrites(DB,job,page,records) : [])
    ] : []),
    ...(openai ? [
      ...openaiCostAbsenceWrites(DB,job,page,records,job.observedAt),
      ...openAICostAnomalyPendingWrites(DB,job,page,records,job.observedAt)
    ] : []),
    ...(target.providerId === 'openrouter' ? [
      ...openRouterActivityWrites(DB,job,page,records),...openRouterCostAnomalyPendingWrites(DB,job,page)
    ] : []),
    ...(target.providerId === 'github' ? await githubPersonalCoverageWrites(DB,job,page,records) : []),
    ...(target.providerId === 'github' ? await githubOrganizationCoverageWrites(DB,job,page,records) : []),
    ...githubOrganizationBudgetRuleWrites(DB,job,organizationBudget),
    ...(target.providerId === 'github' ? await githubCostProductReceiptWrites(DB,job,records,page.observations) : []),
    ...(target.providerId === 'github' ? await githubAnomalyWrites(DB,job,page,records,job.observedAt) : []),
    ...(target.providerId === 'vercel' ? [
      ...vercelDailyChargeProvenanceWrites(DB,job,page,records),...await vercelBillingDayMarkerWrites(DB,job,page),
      ...(!target.cursor && !error && !page.nextCursor ? vercelCostAnomalyPendingWrites(DB,job,records,page) : [])
    ] : []),
    ...(target.providerId === 'oci' ? [
      ...ociCostDetailReceiptWrites(DB,job,records,costPoints),
      ...ociCostAnomalyPendingWrite(DB,job,records),
      ...(hasEmptyOciAccountReport(page) ? [ociEmptyCostAnomalyWrite(DB,job)] : [])
    ] : []),
    ...withdrawInvoiceCosts(DB,job,page),...matmulEmptyDayWrites(DB,job,page),
    capabilityWrite(DB,job,discoverConnectionCapabilities(target.providerId,page)),...scopedMetricRefreshWrites(DB,scopedRefreshJob,scopedRefreshes));
  if (target.providerId === 'anthropic' && records.length) {
    const {periodStart,periodEnd} = previousUtcDay(job.observedAt);
    const comparableDay = records.some(record => record.metricId === 'anthropic.daily_cost'
      && record.billingCurrency === 'USD' && record.scope === 'account' && record.completeness === 'complete'
      && record.sourceType === 'provider_api' && record.sourceRef === anthropicAnalyticsCostRef
      && record.reportedCost !== null && record.billedCost === null
      && record.grain === 'daily' && record.chargePeriodStart === periodStart && record.chargePeriodEnd === periodEnd
      && record.sourceRevision !== null && record.sourceRevision >= periodEnd && record.sourceRevision <= record.observedAt);
    if (comparableDay) writes.push(costAnomalyPendingWrite(DB,job,periodStart.slice(0,10)));
  }
  if (target.providerId === 'fal') {
    writes.push(...await retireFalInvoiceCharges(DB,job,page,previousUtcMonth(scanStartedAt)));
  }
  const alertInputs = ['openai','firecrawl','searchapi','serpapi','scraperapi','compute_network','getblock','tavily','bannerbear','bitly','pdfshift','browserstack','pagerduty','saucelabs','aimlapi','cloudconvert','convertapi','dynadot','github','namesilo','pdfco'].includes(target.providerId)
    ? [...Map.groupBy(points,point => point.observedAt)] : [[job.observedAt,points] as const];
  const alertWrites = await Promise.all(alertInputs.flatMap(([observedAt,measured]) => [
    balanceAlertWrites(DB,{...job,observedAt},measured),
    thresholdAlertWrites(DB,{...job,observedAt},target.providerId,measured,records,organizationBudget ?? undefined)
  ]));
  writes.push(...alertWrites.flat());
  for (const encoded of jsonBatches(resources ?? [],resource => resource)) {
    writes.push(DB.prepare(`
      INSERT INTO collection_resources (connection_id, resource_id, name, seen_at)
      SELECT c.id, json_extract(r.value, '$.id'), json_extract(r.value, '$.name'), ?
      FROM connections c CROSS JOIN json_each(?) r
      WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
      ${posthogAccountKey ? `AND ${posthogInvoiceNotVoided('?', "json_extract(r.value, '$.id')")}` : ''}
      ON CONFLICT (connection_id, resource_id) DO UPDATE SET name = excluded.name, seen_at = excluded.seen_at
      WHERE excluded.seen_at >= collection_resources.seen_at
    `).bind(job.observedAt,encoded,...lease,...(posthogAccountKey ? [posthogAccountKey] : [])));
  }

  const captureClock=snapshotClock===collectionClock ? undefined : snapshotClock;
  const aimlapiCapture = target.providerId==='aimlapi' && !target.cursor &&
    page.aimlapiModelCostDay?.status==='complete' && page.aimlapiWalletEvidence?.debitObservedAt!==undefined;
  const completed = page.completedResourcePrefixes ?? [];
  if (completed.length) writes.push(...completedInventoryWrites(DB,job,scanStartedAt,completed));
  const fullResourceList = resourceCollection && !resourceCollection.inventoryPrefixes && resources !== undefined && !nextCursor?.startsWith(inventoryCursorPrefix) &&
    (target.providerId !== 'supabase' || !error);
  const historyInventory = fullResourceList || completed.some(prefix =>
    (resourceCollection?.historyPrefixes ?? resourceCollection?.collectionPrefixes ?? []).includes(prefix));
  if (fullResourceList && resourceCollection) {
    const organizationResources = target.providerId === 'supabase' ? " OR resource_id GLOB 'organization/*'" : '';
    const inventoryId = target.providerId === 'turso'
      ? "CASE WHEN instr(resource_id, '/instance/') > 0 THEN substr(resource_id,1,instr(resource_id, '/instance/') - 1) ELSE resource_id END"
      : target.providerId === 'supabase' ? "CASE WHEN resource_id GLOB 'organization/*/*' THEN substr(resource_id,1, " +
        "length('organization/') + instr(substr(resource_id,length('organization/')+1),'/') - 1) ELSE resource_id END"
      : target.providerId === 'gitlab' ? "CASE WHEN resource_id GLOB 'namespace/*/*' THEN substr(resource_id,1, " +
        "length('namespace/') + instr(substr(resource_id,length('namespace/')+1),'/') - 1) ELSE resource_id END" : 'resource_id';
    writes.push(DB.prepare(`DELETE FROM metric_current WHERE connection_id = ? AND (substr(resource_id,1,?) = ?${organizationResources})
      AND ${inventoryId} NOT IN (SELECT resource_id FROM collection_resources WHERE connection_id = ? AND seen_at >= ?)
      AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
    `).bind(job.connectionId,resourceCollection.prefix.length,resourceCollection.prefix,job.connectionId,scanStartedAt,...lease),
    DB.prepare(`DELETE FROM collection_resources WHERE connection_id = ? AND seen_at < ?
      AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
    `).bind(job.connectionId,scanStartedAt,...lease));
  }

  // Account reports finish independently of resource paging.
  const refreshed = target.providerId === 'cloudflare' ? undefined : page.refreshMetricIds;
  if (refreshed?.length && (!nextCursor || ['aimlapi','brevo','dataforseo','dynadot','turso','mailersend','mailtrap','namesilo','openai','posthog','sendgrid','telnyx'].includes(target.providerId))) {
    writes.push(DB.prepare(`
      DELETE FROM metric_current WHERE connection_id = ? AND observed_at < ?
      AND metric_id IN (SELECT value FROM json_each(?))
      ${posthogScope ? `AND ${activePosthogInvoiceMetric('metric_current')}` : ''}
      AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
    `).bind(job.connectionId,scanStartedAt,JSON.stringify(refreshed),...lease));
  }
  if (nextCursor || retryCurrentPage) {
    writes.push(DB.prepare(`
      UPDATE connections SET status = ?, last_error = ?, due_at = ?, collection_cursor = ?,
        collection_started_at = ?, collection_sources = COALESCE(?,collection_sources),
        last_collected_at = CASE WHEN ? IS NULL THEN last_collected_at ELSE MAX(COALESCE(last_collected_at,''),?) END,
        resource_inventory_at = COALESCE(?,resource_inventory_at), lease_token = NULL, lease_until = NULL,
        retry_not_before = ?, retry_count = ?
      WHERE id = ? AND generation = ? AND lease_token = ?
    `).bind(openai && retry.notBefore ? 'partial' : 'pending',retryCurrentPage ? target.lastError : error,
      retry.notBefore || Date.now(),nextCursor ?? null,scanStartedAt,sources,
      openai && (points.length || historicalObservations.length) ? job.observedAt : null,job.observedAt,
      historyInventory ? job.observedAt : null,retry.notBefore,retry.count,...lease));
    const results = await DB.batch(writes);
    if (results.at(-1)?.meta.changes && !retry.notBefore) {
      if (aimlapiCapture && nextCursor) {
        await captureAimlapiForecast(DB,job,captureClock).catch(()=>console.warn('aimlapi_forecast_capture_failed'));
      }
      await enqueueConnection(env,job.connectionId);
    }
    return;
  }

  const seconds = findProvider(target.providerId)?.jobs[0]?.intervalSeconds ?? 3600;
  // A completed retry cycle leaves room for a pending history day after the provider's deadline.
  const dueAt = abandonOpenAICursor
    ? retry.notBefore + seconds * 1000 : retry.notBefore || Date.now() + seconds * 1000;
  const collected = !openai || page.sources?.some(source => source.status !== 'unavailable');
  // A listed resource may omit its latest measurement. Keep its last measured value.
  const inventoryFilter = resources === undefined ? '' : `
    AND NOT EXISTS (
      SELECT 1 FROM collection_resources r WHERE r.connection_id = metric_current.connection_id
      AND r.resource_id = metric_current.resource_id AND r.seen_at >= ?
    )`;
  if (refreshed === undefined && !resourceCollection && !['aimlapi','brevo','cloudconvert','convertapi','dynadot','mailtrap','namesilo','sendgrid'].includes(target.providerId) &&
      (resources !== undefined || (target.providerId !== 'cloudflare' && !error))) {
    const resourceFilter = target.providerId === 'cloudflare' ? "AND resource_id LIKE 'd1/%'" : '';
    // A confirmed empty day hides the prior current reading but retains its slot for a later reimport.
    const activityDate = target.providerId === 'openrouter' ? page.openRouterActivityDate : undefined;
    const activityFilter = activityDate
      ? "AND (metric_id NOT GLOB 'openrouter.daily_*' OR period_start IS NOT ?)" : '';
    writes.push(
      DB.prepare(`
        DELETE FROM metric_current WHERE connection_id = ? AND observed_at < ?
        ${resourceFilter}
        ${inventoryFilter}
        ${activityFilter}
        ${posthogScope ? `AND ${activePosthogInvoiceMetric('metric_current')}` : ''}
        AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
      `).bind(job.connectionId, scanStartedAt, ...(resources === undefined ? [] : [scanStartedAt]),
        ...(activityDate ? [activityDate+'T00:00:00.000Z'] : []),...lease)
    );
  }
  // These collectors return inventory only after a complete scan. Independent reports can fail.
  if (resources !== undefined && !resourceCollection && !['aimlapi','bitly','firecrawl','getblock','mailtrap','namesilo','scraperapi','scrapingbee','sendgrid','serpapi','serpex'].includes(target.providerId) &&
      (refreshed === undefined || !error || ['aws','gandi'].includes(target.providerId))) {
    writes.push(DB.prepare(`
      DELETE FROM collection_resources WHERE connection_id = ? AND seen_at < ?
      AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
    `).bind(job.connectionId,scanStartedAt,...lease));
  }
  if (error) {
    writes.push(DB.prepare(`
      INSERT INTO alerts (id, connection_id, kind, created_at)
      SELECT ?, id, 'connection_failed', ? FROM connections
      WHERE id = ? AND generation = ? AND lease_token = ?
      ON CONFLICT DO NOTHING
    `).bind(crypto.randomUUID(), job.observedAt, ...lease));
  } else {
    writes.push(DB.prepare(`
      UPDATE alerts SET resolved_at = ? WHERE connection_id = ? AND kind = 'connection_failed' AND resolved_at IS NULL
      AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
    `).bind(job.observedAt, job.connectionId, ...lease));
  }
  writes.push(
    DB.prepare(`
      UPDATE connections SET status = ?, last_collected_at = CASE WHEN ? THEN MAX(COALESCE(last_collected_at, ''), ?) ELSE last_collected_at END,
        last_error = ?, due_at = ?, resource_inventory_at = COALESCE(?, resource_inventory_at),
        collection_sources = COALESCE(?,collection_sources),
        retry_not_before = ?, retry_count = ?,
        lease_token = NULL, lease_until = NULL, collection_cursor = NULL, collection_started_at = NULL
      WHERE id = ? AND generation = ? AND lease_token = ?
    `).bind(error ? 'partial' : 'connected',collected ? 1 : 0,job.observedAt,error,dueAt,
      (resourceCollection?.inventoryPrefixes ? historyInventory : resources !== undefined) ? job.observedAt : null,
      sources,retry.notBefore,abandonOpenAICursor ? 0 : retry.count,...lease)
  );
  const committed = await DB.batch(writes);
  if (committed.at(-1)?.meta.changes) {
    if (moonshotEvidenceWrites) {
      await reconcileCollectedMoonshotBudget(DB,job,target,moonshotEvidenceWrites,writes,committed,snapshotClock);
    }
    if (aimlapiCapture) {
      await captureAimlapiForecast(DB,job,captureClock).catch(()=>console.warn('aimlapi_forecast_capture_failed'));
    }
    if (target.providerId==='anthropic' && !target.cursor && !page.nextCursor && records.length) {
      await captureAnthropicForecast(DB,job,page,records,captureClock).catch(()=>console.warn('anthropic_forecast_capture_failed'));
    }
    if (target.providerId==='openai' && page.completedDailyCostWindow) {
      await captureOpenAIForecast(DB,job,page,records,captureClock).catch(()=>console.warn('openai_forecast_capture_failed'));
    }
    if (target.providerId==='oci' && records.length) {
      await captureOciForecast(DB,job,records,captureClock).catch(()=>console.warn('oci_forecast_capture_failed'));
    }
    if (target.providerId==='openrouter' && !target.cursor && !page.nextCursor && page.openRouterActivityDate) {
      await captureOpenRouterForecast(DB,job,page,records,captureClock).catch(()=>console.warn('openrouter_forecast_capture_failed'));
    }
    if (target.providerId==='moonshot' && !target.cursor && !page.nextCursor && records.length) {
      await captureMoonshotForecast(DB,job,page,records,captureClock).catch(()=>console.warn('moonshot_forecast_capture_failed'));
    }
  }
  if (target.providerId === 'github' && !target.cursor && !page.nextCursor && page.completedDailyCostWindow?.accountReceipt &&
    committed.at(-1)?.meta.changes) {
    await captureGitHubForecast(DB,job,page,records,snapshotClock===collectionClock ? undefined : snapshotClock)
      .catch(()=>console.warn('github_forecast_capture_failed'));
  }
  if (target.providerId === 'vercel' && committed.at(-1)?.meta.changes) {
    if (!target.cursor && !page.nextCursor && !error && records.length===1 && records[0]) {
      await captureVercelForecastSample(DB,job,records[0],snapshotClock===collectionClock ? undefined : snapshotClock)
        .catch(()=>console.warn('vercel_forecast_capture_failed'));
    }
    await reconcileCollectedVercelBudget(DB,job,target,page,snapshotClock);
  }
  if (dailyBillingCredentials && committed.at(-1)?.meta.changes && !retry.notBefore) {
    const billing = (sources ? JSON.parse(sources) as CollectionSource[] : []).find(source=>source.id==='billing');
    if (billing && billing.status !== 'unavailable' && !billing.error) {
      await collectCloudflareDailyBilling(DB,job,dailyBillingCredentials,snapshotClock);
    }
  }
}
