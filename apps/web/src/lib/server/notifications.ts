import { decryptCredentials, encryptCredentials } from '../../../../../packages/core/src/security.ts';
import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '../../../../../packages/i18n/src/index.ts';
import { aimlapiWalletCharge, moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { findProvider, providerText } from '../../../../../packages/providers/src/public.ts';
import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { formatAlertValue, formatQuotaThreshold } from '../alert-values.ts';
import { aimlapiAnomalyEvidenceHref, isMoonshotProductId, isVercelProductId, moonshotAnomalyEvidenceHref, openAIAnomalyEvidenceHref,
  vercelAnomalyEvidenceHref } from '../cost-anomaly-links.ts';
import { aimlapiCostAnomalyDate } from './aimlapi-cost-anomalies.ts';
import { aimlapiOpeningSnapshotCtes, loadAimlapiOpeningEvidence } from './aimlapi-cost-anomaly-tracking.ts';
import { loadAimlapiModelOpeningEvidence } from './aimlapi-model-opening-notification.ts';
import { cloudflareBudgetKey, cloudflareBudgetProofCurrent, isCloudflareBudgetMetric,
  loadCloudflareBudgetEvidence } from './cloudflare-budget-evidence.ts';
import { loadDeliverableContractReminder } from './contract-reminders.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { moonshotOrganizationConnection } from './cost-anomaly-notification-settings.ts';
import { loadMoonshotBudgetEvidence, moonshotBudgetMonth,
  moonshotBudgetProofCtes, moonshotBudgetProofCurrent } from './moonshot-budget-evidence.ts';
import { moonshotCostAnomalyDate } from './moonshot-cost-anomalies.ts';
import { loadMoonshotProductIncidentEvidence, moonshotProductIncidentProofCtes,
  moonshotProductIncidentProofCurrent } from './moonshot-product-incident-evidence.ts';
import { activeMoonshotBalanceEpisode } from './moonshot-wallet-alert-epoch.ts';
import { moonshotAdminWalletMetric } from './moonshot-wallet-visibility.ts';
import { vercelBilledMetric } from './vercel-billing-coverage.ts';
import { loadVercelBudgetEvidence, previousVercelBudgetMonth, vercelBudgetMonth,
  vercelBudgetProofCtes, vercelBudgetProofCurrent } from './vercel-budget-evidence.ts';
import { loadVercelOpeningEvidence, loadVercelProductOpeningEvidence, vercelAnomalySnapshotCtes } from './vercel-cost-anomaly-tracking.ts';
import { vercelProductIncidentProofCtes, vercelProductIncidentProofCurrent } from './vercel-product-incident-evidence.ts';
import { formatScheduledReport, type ReportSnapshot } from './scheduled-report-data.ts';
import type { ReportCadence } from './scheduled-reports.ts';
import {
  channelKinds, deliverScheduledWebhook, deliverWebhook, validWebhook, type ChannelKind, type DeliveryResult
} from '../../../../../packages/notifications/src/index.ts';

type DeliveryState = 'pending' | 'sent' | 'failed' | 'unconfirmed';
type NotificationEnv = Pick<Env, 'DB' | 'DATA_ENCRYPTION_KEY_V1'>;

interface ChannelSummary {
  kind: ChannelKind;
  revision: string;
  enabled: number;
  blocked: number;
  latest: DeliveryState | null;
}

export async function notificationChannels(db: D1Database) {
  const { results } = await db.prepare(`
    SELECT kind, revision, enabled, blocked,
      (SELECT state FROM notification_outbox WHERE channel = n.kind ORDER BY id DESC LIMIT 1) AS latest
    FROM notification_channels n
  `).all<ChannelSummary>();
  return channelKinds.map((kind) => results.find((row) => row.kind === kind) ??
    { kind, revision: '', enabled: 0, blocked: 0, latest: null });
}

// Connection IDs are generated UUIDs. This namespace is distinct from every provider credential AAD.
function webhookContext(kind: ChannelKind) {
  return 'notification-channel:' + kind;
}

export async function saveNotificationChannel(
  env: NotificationEnv, kind: ChannelKind, revision: string, endpoint: string, enabled: boolean
): Promise<'saved' | 'invalid' | 'conflict'> {
  if ((!revision || endpoint) && !validWebhook(kind, endpoint)) return 'invalid';

  const db = env.DB;
  const replacement = endpoint
    ? await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, webhookContext(kind), { endpoint })
    : null;
  const nextRevision = crypto.randomUUID();
  if (!revision) {
    const { meta } = await db.prepare(`
      INSERT INTO notification_channels (kind, revision, encrypted, enabled) VALUES (?, ?, ?, ?)
      ON CONFLICT(kind) DO NOTHING
    `).bind(kind, nextRevision, replacement, Number(enabled)).run();
    return meta.changes ? 'saved' : 'conflict';
  }
  const { meta } = await db.prepare(`
    UPDATE notification_channels SET
      revision = CASE WHEN enabled <> ?1 OR ?2 IS NOT NULL THEN ?3 ELSE revision END,
      encrypted = COALESCE(?2, encrypted), enabled = ?1,
      blocked = CASE WHEN ?2 IS NOT NULL THEN 0 ELSE blocked END
    WHERE kind = ?4 AND revision = ?5 AND (blocked = 0 OR ?2 IS NOT NULL OR ?1 = 0)
  `).bind(Number(enabled), replacement, nextRevision, kind, revision).run();
  return meta.changes ? 'saved' : 'conflict';
}

export async function removeNotificationChannel(db: D1Database, kind: ChannelKind, revision: string) {
  const { meta } = await db.prepare('DELETE FROM notification_channels WHERE kind = ? AND revision = ?')
    .bind(kind, revision).run();
  return Boolean(meta.changes);
}

export async function queueNotificationTest(db: D1Database, kind: ChannelKind, revision: string, now = Date.now()) {
  const { meta } = await db.prepare(`
    INSERT INTO notification_outbox (channel, locale, time_zone, due_at)
    SELECT n.kind, a.locale, a.time_zone, ? FROM notification_channels n CROSS JOIN admin a
    WHERE a.id = 1 AND n.kind = ? AND n.revision = ? AND n.enabled = 1
      AND (n.last_test_at IS NULL OR n.last_test_at <= ?)
    ON CONFLICT DO NOTHING
  `).bind(now, kind, revision, now - 300_000).run();
  if (meta.changes) return 'queued';
  const current = await db.prepare('SELECT 1 FROM notification_channels WHERE kind = ? AND revision = ? AND enabled = 1')
    .bind(kind, revision).first();
  return current ? 'rate-limited' : 'conflict';
}

export function ociDimensionDigestWrite(db: D1Database, anchorIncidentId: string): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO notification_outbox (channel, oci_dimension_incident_id, locale, time_zone, due_at)
    SELECT n.kind, i.id, a.locale, a.time_zone, COALESCE(unixepoch(i.opened_at), unixepoch()) * 1000
    FROM oci_cost_dimension_incidents i
    JOIN cost_anomaly_notification_settings s ON s.id = 1 AND s.oci_connection_id = i.connection_id
    CROSS JOIN notification_channels n CROSS JOIN admin a
    WHERE i.id = ? AND i.resolved_at IS NULL AND s.enabled = 1 AND s.oci_dimension_digest_enabled = 1
      AND n.enabled = 1 AND a.id = 1 AND NOT EXISTS (
        SELECT 1 FROM oci_cost_dimension_digest_deliveries d WHERE d.billing_account_key = i.billing_account_key
          AND d.currency = i.currency AND d.opened_day = i.opened_day AND d.channel = n.kind
      )
  `).bind(anchorIncidentId);
}

const anomalyLabels = {
  new_spend: 'anomaly.newSpend', spike: 'anomaly.spike', sustained_increase: 'anomaly.sustained'
} as const;

interface ClaimedDelivery {
  kind: ChannelKind;
  revision: string;
  encrypted: string;
  locale: Locale;
  providerId: string | null;
  connectionId: string | null;
  observedAt: string | null;
  origin: string;
  timeZone: string;
  alertKind: string | null;
  metricId: string | null;
  currency: string | null;
  amount: string | null;
  threshold: string | null;
  thresholdUnit: string | null;
  limitValue: string | null;
  thresholdResource: string | null;
  thresholdPeriodStart: string | null;
  thresholdPeriodEnd: string | null;
  budgetSourceAccountKey: string | null;
  anomalyKind: keyof typeof anomalyLabels | null;
  anomalyDay: string | null;
  anomalyId: string | null;
  cloudflareZone: number;
  cloudflareZoneLabel: string | null;
  openrouterGroupKind: 'provider' | 'model' | null;
  openrouterGroupLabel: string | null;
  githubProductLabel: string | null;
  moonshotProductId: string | null;
  moonshotProductLabel: string | null;
  moonshotIncidentPayer: string | null;
  vercelProductId: string | null;
  vercelProductLabel: string | null;
  vercelIncidentPayer: string | null;
  aimlapiModelId: string | null;
  aimlapiModelLabel: string | null;
  contractReminderId: number | null;
  ociDimensionIncidentId: string | null;
  scheduledReportCadence: ReportCadence | null;
  scheduledReportPayload: string | null;
}

async function cloudflareBudgetDeliveryAmount(db:D1Database, job:ClaimedDelivery, id:number, token:string, now:Date) {
  const {connectionId,metricId,currency,threshold,thresholdResource,thresholdPeriodStart,thresholdPeriodEnd} = job;
  if (!connectionId || !metricId || !isCloudflareBudgetMetric(metricId) ||
    thresholdResource !== 'account' || !currency || !threshold) return null;
  const scope = (await loadCloudflareBudgetEvidence(db,now,[connectionId])).get(connectionId);
  if (!scope || scope.periodStart !== thresholdPeriodStart || scope.periodEnd !== thresholdPeriodEnd) return null;
  const assessment = scope.assessments.get(cloudflareBudgetKey(metricId,currency));
  if (!assessment) throw new Error('cloudflare_budget_evidence_pending');

  // Recheck the evidence and notification consent against the leased outbox row before sending.
  const deliverable = await db.prepare(`
    SELECT ${cloudflareBudgetProofCurrent('?5','c.id','v.currency')} AS evidenceCurrent FROM notification_outbox o
    JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?3
    JOIN threshold_alerts v ON v.id=o.threshold_alert_id
    JOIN connections c ON c.id=v.connection_id AND c.provider_id='cloudflare' AND c.status<>'paused'
    JOIN budget_rules r ON r.connection_id=v.connection_id AND r.metric_id=v.metric_id
      AND r.resource_id=v.resource_id AND r.currency=v.currency AND r.threshold=v.threshold
      AND r.coverage='account' AND r.measurement='daily' AND r.notify=1
    WHERE o.id=?1 AND o.lease_token=?2 AND o.state='pending' AND v.resolved_at IS NULL AND v.threshold=?4
  `).bind(id,token,job.revision,threshold,JSON.stringify(assessment.proof)).first<{evidenceCurrent:number}>();
  if (!deliverable) return null;
  // A simultaneous revision may also restore the evidence. Use the bounded outbox retry.
  if (deliverable.evidenceCurrent !== 1) throw new Error('cloudflare_budget_evidence_pending');
  return subtractDecimal(assessment.amount,threshold).startsWith('-') ? null : assessment.amount;
}

async function vercelBudgetDeliveryAmount(db:D1Database,job:ClaimedDelivery,id:number,token:string,now:Date) {
  const {connectionId,metricId,currency,threshold,thresholdResource,thresholdPeriodStart,thresholdPeriodEnd}=job;
  if (!connectionId || metricId!==vercelBilledMetric || thresholdResource!=='account' || currency!=='USD' || !threshold) return null;
  if (!thresholdPeriodStart) return null;
  const previous=vercelBudgetMonth(now).periodStart!==thresholdPeriodStart ? thresholdPeriodStart : undefined;
  const scope=(await loadVercelBudgetEvidence(db,now,[connectionId],previous)).get(connectionId);
  if (!scope || scope.paused || scope.periodStart!==thresholdPeriodStart || scope.periodEnd!==thresholdPeriodEnd) return null;
  if (!scope.assessment) throw new Error('vercel_budget_evidence_pending');

  const deliverable=await db.prepare(`WITH ${vercelBudgetProofCtes('?6','?5')}
    SELECT ${vercelBudgetProofCurrent('?5')} AS evidenceCurrent FROM notification_outbox o
    JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?3
    JOIN threshold_alerts v ON v.id=o.threshold_alert_id AND v.connection_id=?6
      AND v.kind='budget_threshold' AND v.metric_id='${vercelBilledMetric}' AND v.currency='USD'
      AND v.resource_id='account' AND v.period_start=?7 AND v.period_end=?8
    JOIN connections c ON c.id=v.connection_id AND c.provider_id='vercel' AND c.status<>'paused'
    JOIN budget_rules r ON r.connection_id=v.connection_id AND r.metric_id=v.metric_id
      AND r.resource_id=v.resource_id AND r.currency=v.currency AND r.threshold=v.threshold
      AND r.coverage='account' AND r.measurement='daily' AND r.notify=1
    WHERE o.id=?1 AND o.lease_token=?2 AND o.state='pending' AND v.resolved_at IS NULL AND v.threshold=?4`)
    .bind(id,token,job.revision,threshold,scope.proof,connectionId,scope.periodStart,scope.periodEnd)
    .first<{evidenceCurrent:number}>();
  if (!deliverable) return null;
  if (deliverable.evidenceCurrent!==1) throw new Error('vercel_budget_evidence_pending');
  return subtractDecimal(scope.assessment.amount,threshold).startsWith('-') ? null :
    {amount:scope.assessment.amount,periodStart:scope.periodStart,through:scope.through};
}

async function moonshotBudgetDeliveryAmount(db:D1Database,job:ClaimedDelivery,id:number,token:string,now:Date) {
  const {connectionId,metricId,currency,threshold,thresholdResource,thresholdPeriodStart,thresholdPeriodEnd,budgetSourceAccountKey} = job;
  if (!connectionId || metricId!==moonshotDailyCharge || thresholdResource!=='account' ||
      (currency!=='USD' && currency!=='CNY') || !threshold || !thresholdPeriodStart || !thresholdPeriodEnd ||
      !budgetSourceAccountKey) return null;
  const previous=moonshotBudgetMonth(now).periodStart!==thresholdPeriodStart ? thresholdPeriodStart : undefined;
  const scope=(await loadMoonshotBudgetEvidence(db,now,[connectionId],previous)).get(connectionId);
  if (!scope || scope.paused || scope.periodStart!==thresholdPeriodStart || scope.periodEnd!==thresholdPeriodEnd) return null;
  if (!scope.proof || !scope.payer || !scope.currency) throw new Error('moonshot_budget_evidence_pending');
  const validUntil=Date.parse(scope.validUntil);
  const cancellation={kind:'cancel' as const,proof:scope.proof,connectionId,validUntil};
  if (scope.payer!==budgetSourceAccountKey || scope.currency!==currency) return cancellation;

  const deliverable=await db.prepare(`WITH ${moonshotBudgetProofCtes('?6','?5')}
    SELECT ${moonshotBudgetProofCurrent('?5')} AS evidenceCurrent,o.due_at AS leaseExpiresAt FROM notification_outbox o
    JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?3
    JOIN threshold_alerts v ON v.id=o.threshold_alert_id AND v.connection_id=?6
      AND v.kind='budget_threshold' AND v.metric_id='${moonshotDailyCharge}' AND v.currency=?9
      AND v.resource_id='account' AND v.period_start=?7 AND v.period_end=?8 AND v.source_account_key=?10
    JOIN connections c ON c.id=v.connection_id AND c.provider_id='moonshot' AND c.status<>'paused'
    JOIN budget_rules r ON r.connection_id=v.connection_id AND r.metric_id=v.metric_id
      AND r.resource_id=v.resource_id AND r.currency=v.currency AND r.threshold=v.threshold
      AND r.coverage='account' AND r.measurement='daily' AND r.notify=1 AND r.source_account_key=?10
    WHERE o.id=?1 AND o.lease_token=?2 AND o.state='pending' AND v.resolved_at IS NULL AND v.threshold=?4`)
    .bind(id,token,job.revision,threshold,scope.proof,connectionId,scope.periodStart,scope.periodEnd,currency,budgetSourceAccountKey)
    .first<{evidenceCurrent:number;leaseExpiresAt:number}>();
  if (!deliverable) return null;
  if (deliverable.evidenceCurrent!==1) throw new Error('moonshot_budget_evidence_pending');
  if (previous && scope.through!==scope.periodEnd) return {kind:'defer' as const,until:validUntil};
  if (!scope.assessment) throw new Error('moonshot_budget_evidence_pending');
  return subtractDecimal(scope.assessment.amount,threshold).startsWith('-') ? cancellation :
    {kind:'send' as const,amount:scope.assessment.amount,validUntil,leaseExpiresAt:deliverable.leaseExpiresAt};
}

function anomalyLink(origin: string, id: string) {
  return origin + '/costs?' + new URLSearchParams({ incident: id }) + '#cost-anomaly-' + encodeURIComponent(id);
}

async function canDeliverVercelOpening(db:D1Database,job:ClaimedDelivery,id:number,token:string,now:Date):Promise<boolean> {
  if (job.providerId!=='vercel' || !job.connectionId || !job.anomalyDay || job.currency!=='USD') return false;
  const evidence=await loadVercelOpeningEvidence(db,job.connectionId,job.anomalyDay,now);
  if (!evidence) return false;
  const {series}=evidence;
  const rule=series?.assessment.thresholds;
  const snapshot=vercelAnomalySnapshotCtes('?4',"json_extract(?5,'$.days')","'9999-12-31T23:59:59.999Z'");
  const current=await db.prepare(`WITH ${snapshot}
    SELECT json_extract(?5,'$.signature')=v.signature AND (?6 IS NULL OR
      (?6=COALESCE(t.minimum_absolute_increase,?8) AND ?7=COALESCE(t.minimum_relative_increase_bps,?9))) AS evidenceCurrent
    FROM notification_outbox o JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?3
    JOIN cost_anomaly_incidents i ON i.id=o.anomaly_incident_id AND i.metric_id='${vercelBilledMetric}'
      AND i.connection_id=?4 AND i.resolved_at IS NULL
    JOIN cost_anomaly_notification_settings s ON s.id=1 AND s.enabled=1 AND s.vercel_connection_id=i.connection_id
    JOIN connections c ON c.id=i.connection_id AND c.provider_id='vercel' AND c.status<>'paused'
    CROSS JOIN vercel_snapshot v LEFT JOIN cost_anomaly_thresholds t ON t.currency='USD'
    WHERE o.id=?1 AND o.lease_token=?2 AND o.state='pending'`)
    .bind(id,token,job.revision,job.connectionId,evidence.proof,rule?.minimumAbsoluteIncrease ?? null,
      rule?.minimumRelativeIncreaseBps ?? null,defaultCostAnomalyThresholds.minimumAbsoluteIncrease,
      defaultCostAnomalyThresholds.minimumRelativeIncreaseBps).first<{evidenceCurrent:number}>();
  if (!current) return false;
  if (current.evidenceCurrent!==1) throw new Error('vercel_notification_evidence_changed');
  return series?.receiptState === 'comparable' && series.assessment.kind === job.anomalyKind &&
    series.assessment.observed === job.amount && series.assessment.expected === job.threshold;
}

async function canDeliverAimlapiOpening(db:D1Database,job:ClaimedDelivery,id:number,token:string,clock:()=>number) {
  const model=job.aimlapiModelId;
  if (job.providerId!=='aimlapi' || (!model && job.metricId!==aimlapiWalletCharge) || !job.connectionId || !job.anomalyDay || job.currency!=='USD')
    return false;
  const now=new Date(clock());
  if (!aimlapiCostAnomalyDate(job.anomalyDay,now)) return false;
  const evidence=model ? await loadAimlapiModelOpeningEvidence(db,job.connectionId,job.anomalyDay,model,now)
    : await loadAimlapiOpeningEvidence(db,job.connectionId,job.anomalyDay,now);
  const series=evidence?.series;
  const snapshot=aimlapiOpeningSnapshotCtes('?4',"json_extract(?5,'$.start')","json_extract(?5,'$.end')",'?6',"'9999-12-31T23:59:59.999Z'",!!model);
  const openingEvidence=model ? 'i.aimlapi_model_opening_evidence' : 'i.aimlapi_opening_evidence';
  const metric=model ? `'${aimlapiWalletCharge}/'||i.billing_account_key||'/'||i.aimlapi_model_id` : `'${aimlapiWalletCharge}'`;
  const current=await db.prepare(`WITH ${snapshot}
    SELECT o.due_at AS leaseExpiresAt,(a.signature IS json_extract(?5,'$.signature')
      ${model ? "AND (CASE WHEN a.payer IS NOT NULL THEN w.modelSignature END) IS json_extract(?5,'$.modelSignature')" : ''}) AS evidenceCurrent,
      a.payer=i.billing_account_key AND a.payer=?7
      AND ${model ? "json_extract(?5,'$.modelSemantic')" : 'a.semantic'}=${openingEvidence}
      AND i.opening_assessment=?8 AS openingCurrent,
      c.status='pending' AND c.collection_started_at IS NOT NULL AND c.collection_cursor GLOB 'aiml:????-??-??:*:[0-9]*:s'
        AND c.generation=json_extract(${openingEvidence},'$[1]') AND NOT EXISTS (
          SELECT 1 FROM aimlapi_wallet_forecast_receipts r WHERE r.connection_id=c.id AND r.generation=c.generation
            AND r.billing_account_key<>i.billing_account_key
        ) AS awaitingManagement
    FROM notification_outbox o JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?3
    JOIN cost_anomaly_incidents i ON i.id=o.anomaly_incident_id AND i.id=?9 AND i.connection_id=?4
      AND i.metric_id=${metric} AND i.aimlapi_model_id IS ?11 AND i.aimlapi_model_label IS ?12
      AND i.currency='USD' AND i.opened_day=?10 AND i.resolved_at IS NULL
    JOIN cost_anomaly_notification_settings s ON s.id=1 AND s.enabled=1 AND s.aimlapi_connection_id=i.connection_id
      ${model ? 'AND s.aimlapi_model_connection_id=i.connection_id' : ''}
    JOIN connections c ON c.id=i.connection_id AND c.provider_id='aimlapi' AND c.status<>'paused'
    LEFT JOIN aimlapi_snapshot a ON 1 ${model ? 'CROSS JOIN aimlapi_model_window w' : ''}
    WHERE o.id=?1 AND o.lease_token=?2 AND o.state='pending'`)
    .bind(id,token,job.revision,job.connectionId,evidence?.proof ?? null,now.toISOString(),evidence?.billingAccountKey ?? null,
      series ? JSON.stringify(series.assessment) : null,job.anomalyId,job.anomalyDay,model,job.aimlapiModelLabel)
    .first<{leaseExpiresAt:number;evidenceCurrent:number;openingCurrent:number;awaitingManagement:number}>();
  if (!current) return false;
  // A change during evaluation (including a UTC retention rollover) needs a fresh, bounded outbox attempt.
  const checkedAt=new Date(clock());
  if (current.awaitingManagement===1 || current.leaseExpiresAt<=checkedAt.getTime() || current.evidenceCurrent!==1 ||
    now.toISOString().slice(0,10)!==checkedAt.toISOString().slice(0,10))
    throw new Error('aimlapi_notification_evidence_changed');
  return current.openingCurrent===1 && series?.receiptState==='comparable' && series.assessment.kind===job.anomalyKind &&
    series.assessment.observed===job.amount && series.assessment.expected===job.threshold;
}

function webhookLabel(kind: ChannelKind, label: string) {
  // Slack interprets angle brackets as links and mentions.
  return kind === 'slack' ? label.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') : label;
}

async function prepareMoonshotProductDelivery(db:D1Database,job:ClaimedDelivery,id:number,token:string,clock:()=>number) {
  const {connectionId,currency,anomalyDay,anomalyId,moonshotIncidentPayer:payer,moonshotProductId:product} = job;
  const discard = async () => {
    await db.prepare("DELETE FROM notification_outbox WHERE id=? AND lease_token=? AND state='pending'").bind(id,token).run();
    return false;
  };
  const now = new Date(clock());
  if (job.providerId!=='moonshot' || !connectionId || !payer || !/^[a-f0-9]{64}$/.test(payer) ||
      (currency!=='USD' && currency!=='CNY') || !product || !isMoonshotProductId(product) ||
      !anomalyDay || !moonshotCostAnomalyDate(anomalyDay,now) || !anomalyId) return discard();
  const [evidence,rules] = await Promise.all([
    loadMoonshotProductIncidentEvidence(db,connectionId,payer,currency,anomalyDay,now.toISOString()),
    loadCostAnomalyThresholds(db,[currency])
  ]);
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps}=rules[0] ?? defaultCostAnomalyThresholds;
  const assessment = evidence && evaluateDailyCostAnomaly({date:anomalyDay,currency,minimumAbsoluteIncrease,minimumRelativeIncreaseBps,
    samples:evidence.days.map(({date,products})=>({date,amount:products.find(({id})=>id===product)?.amount ?? '0'}))});
  const current=await db.prepare(`WITH ${moonshotProductIncidentProofCtes('?4','?5','?6','?7','?8')}
    SELECT o.due_at AS leaseExpiresAt,${moonshotProductIncidentProofCurrent('?8')} AS evidenceCurrent,
      i.opening_assessment=?11 AND (i.opening_assessment ->> '$.observed')=?16
        AND (i.opening_assessment ->> '$.expected')=?17 AS openingCurrent,
      COALESCE(r.minimum_absolute_increase,?12)=?13 AND COALESCE(r.minimum_relative_increase_bps,?14)=?15 AS ruleCurrent
    FROM notification_outbox o JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?3
    JOIN cost_anomaly_incidents i ON i.id=o.anomaly_incident_id AND i.id=?9 AND i.connection_id=?4
      AND i.billing_account_key=?5 AND i.currency=?6 AND i.opened_day=?7 AND i.resolved_at IS NULL
      AND i.moonshot_product_id=?10 AND i.metric_id='${moonshotDailyCharge}/'||?5||'/'||?10
    JOIN connections c ON c.id=i.connection_id AND ${moonshotOrganizationConnection}
    JOIN moonshot_forecast_payers p ON p.connection_id=c.id AND p.billing_account_key=i.billing_account_key
      AND p.currency=i.currency
    JOIN cost_anomaly_notification_settings s ON s.id=1 AND s.enabled=1 AND s.moonshot_connection_id=c.id
      AND s.moonshot_product_connection_id=c.id
    LEFT JOIN cost_anomaly_thresholds r ON r.currency=i.currency
    WHERE o.id=?1 AND o.lease_token=?2 AND o.state='pending'
      AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents account WHERE account.billing_account_key=i.billing_account_key
        AND account.currency=i.currency AND account.metric_id='${moonshotDailyCharge}' AND account.opened_day=i.opened_day)
  `).bind(id,token,job.revision,connectionId,payer,currency,anomalyDay,evidence?.proof ?? null,anomalyId,product,
    assessment ? JSON.stringify(assessment) : null,defaultCostAnomalyThresholds.minimumAbsoluteIncrease,minimumAbsoluteIncrease,
    defaultCostAnomalyThresholds.minimumRelativeIncreaseBps,minimumRelativeIncreaseBps,job.amount,job.threshold)
    .first<{leaseExpiresAt:number;evidenceCurrent:number;openingCurrent:number;ruleCurrent:number}>();
  if (!current) return discard();
  if (!evidence || current.evidenceCurrent!==1 || current.ruleCurrent!==1 || current.leaseExpiresAt<=clock())
    throw new Error('moonshot_product_notification_evidence_changed');
  if (current.openingCurrent===1 && assessment?.kind===job.anomalyKind) return true;

  // A correction can restore the originally reported opening after the read. Preserve that delivery for retry.
  const {meta} = await db.prepare(`WITH ${moonshotProductIncidentProofCtes('?3','?4','?5','?6','?7')}
    DELETE FROM notification_outbox WHERE id=?1 AND lease_token=?2 AND state='pending' AND due_at>?12
      AND ${moonshotProductIncidentProofCurrent('?7')}
      AND COALESCE((SELECT minimum_absolute_increase FROM cost_anomaly_thresholds WHERE currency=?5),?8)=?9
      AND COALESCE((SELECT minimum_relative_increase_bps FROM cost_anomaly_thresholds WHERE currency=?5),?10)=?11`)
    .bind(id,token,connectionId,payer,currency,anomalyDay,evidence.proof,defaultCostAnomalyThresholds.minimumAbsoluteIncrease,
      minimumAbsoluteIncrease,defaultCostAnomalyThresholds.minimumRelativeIncreaseBps,minimumRelativeIncreaseBps,clock()).run();
  if (!meta.changes) throw new Error('moonshot_product_notification_evidence_changed');
  return false;
}

async function prepareVercelProductDelivery(db:D1Database,job:ClaimedDelivery,id:number,token:string,clock:()=>number) {
  const {connectionId,anomalyDay,anomalyId,vercelIncidentPayer:payer,vercelProductId:product} = job;
  const discard = async () => {
    await db.prepare("DELETE FROM notification_outbox WHERE id=? AND lease_token=? AND state='pending'").bind(id,token).run();
    return false;
  };
  if (job.providerId!=='vercel' || job.currency!=='USD' || !connectionId || !anomalyDay || !anomalyId ||
      !payer || !/^[a-f0-9]{64}$/.test(payer) || !product || !isVercelProductId(product)) return discard();
  const evidence=await loadVercelProductOpeningEvidence(db,connectionId,payer,anomalyDay,new Date(clock()));
  if (!evidence) throw new Error('vercel_product_notification_evidence_pending');
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps}=evidence.series.assessment.thresholds;
  const assessment=evaluateDailyCostAnomaly({
    date:anomalyDay,currency:'USD',minimumAbsoluteIncrease,minimumRelativeIncreaseBps,
    samples:evidence.products.days.map(({date,products})=>({date,amount:products.find(({id})=>id===product)?.amount ?? '0'}))
  });
  const account=vercelAnomalySnapshotCtes('?4',"json_extract(?6,'$.days')","'9999-12-31T23:59:59.999Z'");
  const productEvidence=vercelProductIncidentProofCtes('?4','?5','?7');
  const eligibility=`WITH ${account}, ${productEvidence}, deliverable AS MATERIALIZED (
    SELECT o.due_at AS leaseExpiresAt,
      json_extract(?6,'$.signature')=v.signature AND ${vercelProductIncidentProofCurrent('?7')}
        AND COALESCE(r.minimum_absolute_increase,?14)=?12 AND COALESCE(r.minimum_relative_increase_bps,?15)=?13 AS evidenceCurrent,
      i.opening_assessment=?11 AS openingCurrent,i.opening_assessment AS openingAssessment
    FROM notification_outbox o JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?3
    JOIN cost_anomaly_incidents i ON i.id=o.anomaly_incident_id AND i.id=?8 AND i.connection_id=?4
      AND i.billing_account_key=?5 AND i.currency='USD' AND i.opened_day=?10 AND i.resolved_at IS NULL
      AND i.vercel_product_id=?9 AND i.metric_id='${vercelBilledMetric}/'||?5||'/'||?9
    JOIN connections c ON c.id=i.connection_id AND c.provider_id='vercel' AND c.status<>'paused'
      AND c.generation=i.vercel_product_generation AND c.id=i.vercel_product_last_connection_id
    JOIN cost_anomaly_notification_settings s ON s.id=1 AND s.enabled=1 AND s.vercel_connection_id=c.id
      AND s.vercel_product_connection_id=c.id
    CROSS JOIN vercel_snapshot v LEFT JOIN cost_anomaly_thresholds r ON r.currency='USD'
    WHERE o.id=?1 AND o.lease_token=?2 AND o.state='pending'
      AND NOT EXISTS (SELECT 1 FROM cost_anomaly_incidents account WHERE account.billing_account_key=i.billing_account_key
        AND account.currency=i.currency AND account.metric_id='${vercelBilledMetric}' AND account.opened_day=i.opened_day)
  )`;
  const binding=[id,token,job.revision,connectionId,payer,evidence.proof,evidence.productProof,anomalyId,product,anomalyDay,
    JSON.stringify(assessment),minimumAbsoluteIncrease,minimumRelativeIncreaseBps,defaultCostAnomalyThresholds.minimumAbsoluteIncrease,
    defaultCostAnomalyThresholds.minimumRelativeIncreaseBps] as const;
  const current=await db.prepare(`${eligibility} SELECT * FROM deliverable`).bind(...binding)
    .first<{leaseExpiresAt:number;evidenceCurrent:number;openingCurrent:number;openingAssessment:string}>();
  if (!current) return discard();
  if (current.evidenceCurrent!==1 || current.leaseExpiresAt<=clock()) throw new Error('vercel_product_notification_evidence_changed');
  const opening=JSON.parse(current.openingAssessment) as DailyCostAnomaly;
  const productDates=new Set(evidence.products.days.map(({date})=>date));
  const baselineDays=evidence.products.days.filter(({date})=>date>=opening.baseline.start && date<opening.baseline.end).length;
  if (assessment.kind==='unavailable' || baselineDays<opening.baseline.usableDays ||
      opening.evidence.some(({date})=>!productDates.has(date))) throw new Error('vercel_product_notification_evidence_pending');
  if (current.openingCurrent===1) return true;

  // Recheck both snapshots in one D1 transaction. Each statement stays within SQLite's nesting limit.
  const verifiedAccount=vercelAnomalySnapshotCtes('?4',"json_extract(?5,'$.days')","'9999-12-31T23:59:59.999Z'");
  const verifiedProducts=vercelProductIncidentProofCtes('?4','?5','?6');
  const owned=[id,token,clock()] as const;
  const [,canceled]=await db.batch([
    db.prepare(`WITH ${verifiedAccount}
      UPDATE notification_outbox SET due_at=due_at WHERE id=?1 AND lease_token=?2 AND state='pending' AND due_at>?3
        AND json_extract(?5,'$.signature')=(SELECT signature FROM vercel_snapshot)
        AND ?6=COALESCE((SELECT minimum_absolute_increase FROM cost_anomaly_thresholds WHERE currency='USD'),?8)
        AND ?7=COALESCE((SELECT minimum_relative_increase_bps FROM cost_anomaly_thresholds WHERE currency='USD'),?9)`)
      .bind(...owned,connectionId,evidence.proof,minimumAbsoluteIncrease,minimumRelativeIncreaseBps,
        defaultCostAnomalyThresholds.minimumAbsoluteIncrease,defaultCostAnomalyThresholds.minimumRelativeIncreaseBps),
    db.prepare(`WITH ${verifiedProducts}
      DELETE FROM notification_outbox WHERE id=?1 AND lease_token=?2 AND state='pending' AND due_at>?3
        AND changes()=1 AND ${vercelProductIncidentProofCurrent('?6')}`)
      .bind(...owned,connectionId,payer,evidence.productProof)
  ]);
  if (!canceled?.meta.changes) throw new Error('vercel_product_notification_evidence_changed');
  return false;
}

function deliveryMessage(job: ClaimedDelivery): string {
  if (!job.observedAt) return t(job.locale, 'notifications.testMessage');
  const provider = job.providerId ? findProvider(job.providerId) : undefined;
  const service = provider?.synthetic ? t(job.locale, 'connections.synthetic') : provider?.name ?? t(job.locale, 'common.unknown');
  const low = job.alertKind === 'low_balance';
  const quota = job.alertKind === 'quota_threshold';
  const budget = job.alertKind === 'budget_threshold';
  const details: string[] = [];
  const { currency, metricId, amount, threshold, thresholdUnit, limitValue } = job;
  if (provider && metricId && provider.metrics.some((metric) => metric.id === metricId)) {
    details.push(providerText(job.locale, provider.id, metricId));
  }
  if (job.anomalyKind) {
    if (!job.anomalyDay || !job.anomalyId || !currency || amount === null || threshold === null) throw new Error('invalid_anomaly_delivery');
    if (job.cloudflareZone) {
      const scope = t(job.locale, 'costChanges.cloudflareZone');
      details.push(job.cloudflareZoneLabel ? scope + ' · ' + webhookLabel(job.kind, job.cloudflareZoneLabel) : scope);
    }
    if (job.openrouterGroupKind && job.openrouterGroupLabel) {
      const scope = t(job.locale,job.openrouterGroupKind === 'provider' ? 'costChanges.openRouterProvider' : 'costChanges.openRouterModel');
      details.push(scope + ' · ' + webhookLabel(job.kind,job.openrouterGroupLabel));
    }
    if (job.aimlapiModelLabel) {
      details.push(t(job.locale,'costChanges.openRouterModel') + ' · ' + webhookLabel(job.kind,job.aimlapiModelLabel));
    }
    const productLabel=job.githubProductLabel ?? job.moonshotProductLabel ?? job.vercelProductLabel;
    if (productLabel) {
      details.push(t(job.locale,'costChanges.product') + ' · ' + webhookLabel(job.kind,productLabel));
    }
    const money = (value: string) => formatAlertValue(job.locale, value, currency, 'money');
    const reportingTimeZone = job.providerId === 'moonshot' ? 'Asia/Shanghai'
      : job.providerId === 'vercel' ? 'America/Los_Angeles' : 'UTC';
    const lines = [
      t(job.locale, 'brand.name') + ' · ' + t(job.locale, 'anomaly.title'),
      service, ...details, t(job.locale, anomalyLabels[job.anomalyKind]),
      t(job.locale, 'anomaly.expected') + ' · ' + money(threshold),
      t(job.locale, 'anomaly.observed') + ' · ' + money(amount),
      ...(job.vercelProductId ? [t(job.locale,'metric.delta') + ' · ' + money(subtractDecimal(amount,threshold))] : []),
      formatCalendarDate(job.locale, job.anomalyDay) + ' (' + reportingTimeZone + ')',
      ...(job.metricId==='openai.daily_cost' && job.connectionId
        ? [job.origin+openAIAnomalyEvidenceHref(job.connectionId,job.anomalyDay)] : []),
      ...(job.metricId===vercelBilledMetric && job.connectionId
        ? [job.origin+vercelAnomalyEvidenceHref(job.connectionId,job.anomalyDay)] : []),
      ...(job.providerId==='aimlapi' && (job.metricId===aimlapiWalletCharge || job.aimlapiModelId) && job.connectionId
        ? [job.origin+aimlapiAnomalyEvidenceHref(job.connectionId,job.anomalyDay,job.aimlapiModelId ? job.anomalyId : undefined)] : [])
    ];
    const incident = anomalyLink(job.origin,job.anomalyId);
    if (job.connectionId && (job.moonshotProductId || job.vercelProductId)) {
      const evidence = job.origin+(job.moonshotProductId
        ? moonshotAnomalyEvidenceHref(job.connectionId,job.anomalyDay,job.moonshotProductId)
        : vercelAnomalyEvidenceHref(job.connectionId,job.anomalyDay,job.vercelProductId ?? undefined));
      const direct = [...lines,evidence,incident].join('\n');
      // Percent-encoded product names can exceed Discord's content limit. Incident history links to the dated evidence.
      if (job.kind!=='discord' || direct.length<=2_000) return direct;
    }
    if (!job.aimlapiModelId) lines.push(incident);
    return lines.join('\n');
  }
  if (low && currency && amount !== null && threshold !== null) {
    // Keep sub-cent differences visible without converting either decimal string to Number.
    const money = (value: string) => formatNumber(job.locale, value, {
      style: 'currency', currency, maximumFractionDigits: Math.min(100, Math.max(3, value.split('.')[1]?.length ?? 0))
    });
    details.push(t(job.locale, 'balanceRules.observed') + ' · ' + money(amount),
      t(job.locale, 'balanceRules.threshold') + ' · ' + money(threshold));
  }
  if ((quota || budget) && amount !== null && limitValue !== null && thresholdUnit) {
    const value = (input: string) => formatAlertValue(job.locale, input, currency, thresholdUnit);
    details.push(t(job.locale, 'metric.value') + ' · ' + value(amount),
      t(job.locale, budget ? 'alertRules.budgetAmount' : 'metric.limit') + ' · ' + value(limitValue));
    if (quota && threshold !== null) details.push(formatQuotaThreshold(job.locale, threshold));
  }
  const title = quota ? 'alerts.quotaThreshold' : budget ? 'alerts.budgetThreshold'
    : low ? 'alerts.lowBalance' : 'alerts.connectionFailed';
  let href='/alerts';
  if (budget && (job.providerId==='vercel' || job.providerId==='moonshot') && job.connectionId && job.thresholdPeriodStart) {
    const moonshot=job.providerId==='moonshot';
    const timeZone=moonshot ? 'Asia/Shanghai' : 'America/Los_Angeles';
    const period=new Intl.DateTimeFormat(job.locale,{timeZone,year:'numeric',month:'long'});
    details.push(period.format(new Date(job.thresholdPeriodStart)) + ' (' + timeZone + ')');
    const from=moonshot
      ? new Date(Date.parse(job.thresholdPeriodStart)+8*3_600_000).toISOString().slice(0,10)
      : job.thresholdPeriodStart.slice(0,10);
    href='/dashboards/'+job.providerId+'?' + new URLSearchParams({connection:job.connectionId,section:'billing',from});
  }
  return [
    t(job.locale, 'brand.name') + ' · ' + t(job.locale, title),
    service, ...details, formatDateTime(job.locale, job.timeZone, job.observedAt) + ' (' + job.timeZone + ')', job.origin + href
  ].join('\n');
}

const maxAttempts = 4;
const backoff = [300_000, 900_000, 3_600_000];

export async function drainNotificationOutbox(
  env: NotificationEnv, limit: 1 | 3, request: typeof fetch = fetch, clock = Date.now
) {
  const db = env.DB;
  const { results } = await db.prepare(`
    SELECT id, attempts, lease_token IS NOT NULL AS leased,
      (scheduled_report_cadence IS NOT NULL OR anomaly_incident_id IS NOT NULL OR oci_dimension_incident_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM threshold_alerts v WHERE v.id=notification_outbox.threshold_alert_id
          AND v.kind='budget_threshold' AND v.metric_id='${moonshotDailyCharge}' AND v.source_account_key IS NOT NULL))
        AS requiresConfirmation
    FROM notification_outbox WHERE state = 'pending' AND due_at <= ? ORDER BY due_at, id LIMIT ?
  `).bind(clock(), limit).all<{ id: number; attempts: number; requiresConfirmation: number; leased: number }>();
  for (const { id, attempts, requiresConfirmation, leased } of results) {
    if (attempts >= maxAttempts || (requiresConfirmation && leased)) {
      // A stopped worker may already have sent this message before its lease expired.
      await db.prepare(`
        UPDATE notification_outbox SET state = 'unconfirmed', lease_token = NULL
        WHERE id = ? AND state = 'pending' AND due_at <= ? AND attempts = ?
      `).bind(id, clock(), attempts).run();
      continue;
    }
    const token = crypto.randomUUID();
    const now = clock();
    const claim = await db.prepare(`
      UPDATE notification_outbox SET attempts = attempts + 1, lease_token = ?, due_at = ?
      WHERE id = ? AND state = 'pending' AND due_at <= ? AND attempts = ? RETURNING attempts
    `).bind(token, now + 60_000, id, now, attempts).first<{ attempts: number }>();
    if (!claim) continue;
    let job: ClaimedDelivery | null = null;
    let result: DeliveryResult | 'unconfirmed';
    let retryAfter = 0;
    let vercelBudget: Awaited<ReturnType<typeof vercelBudgetDeliveryAmount>>=null;
    try {
      job = await db.prepare(`
        SELECT n.kind, n.revision, n.encrypted, o.locale, o.contract_reminder_id AS contractReminderId,
          o.oci_dimension_incident_id AS ociDimensionIncidentId, c.provider_id AS providerId, c.id AS connectionId,
          o.scheduled_report_cadence AS scheduledReportCadence, o.scheduled_report_payload AS scheduledReportPayload,
          COALESCE(a.kind, v.kind) AS alertKind, COALESCE(d.metric_id, v.metric_id, i.metric_id) AS metricId,
          COALESCE(d.currency, NULLIF(v.currency, ''), i.currency) AS currency,
          COALESCE(d.amount, v.amount, i.opening_assessment ->> '$.observed') AS amount,
          COALESCE(d.threshold, v.threshold, i.opening_assessment ->> '$.expected') AS threshold,
          v.unit AS thresholdUnit, v.limit_value AS limitValue,
          v.resource_id AS thresholdResource, v.period_start AS thresholdPeriodStart, v.period_end AS thresholdPeriodEnd,
          v.source_account_key AS budgetSourceAccountKey,
          i.opening_assessment ->> '$.kind' AS anomalyKind, i.opened_day AS anomalyDay, i.id AS anomalyId,
          i.cloudflare_zone_id IS NOT NULL AS cloudflareZone,
          CASE WHEN i.cloudflare_zone_label <> i.cloudflare_zone_id THEN i.cloudflare_zone_label END AS cloudflareZoneLabel,
          i.openrouter_group_kind AS openrouterGroupKind,i.openrouter_group_label AS openrouterGroupLabel,
          i.github_product_label AS githubProductLabel,i.aimlapi_model_id AS aimlapiModelId,i.aimlapi_model_label AS aimlapiModelLabel,
          i.moonshot_product_id AS moonshotProductId,i.moonshot_product_label AS moonshotProductLabel,
          CASE WHEN i.moonshot_product_id IS NOT NULL THEN i.billing_account_key END AS moonshotIncidentPayer,
          i.vercel_product_id AS vercelProductId,i.vercel_product_label AS vercelProductLabel,
          CASE WHEN i.vercel_product_id IS NOT NULL THEN i.billing_account_key END AS vercelIncidentPayer,
          COALESCE(a.created_at, v.created_at, i.opened_at) AS observedAt, admin.canonical_origin AS origin, o.time_zone AS timeZone
        FROM notification_outbox o JOIN notification_channels n ON n.kind = o.channel
        JOIN admin ON admin.id = 1 LEFT JOIN alerts a ON a.id = o.alert_id
        LEFT JOIN threshold_alerts v ON v.id = o.threshold_alert_id
        LEFT JOIN cost_anomaly_incidents i ON i.id = o.anomaly_incident_id
        LEFT JOIN connections c ON c.id = COALESCE(a.connection_id, v.connection_id, i.connection_id)
        LEFT JOIN balance_alert_details d ON d.alert_id = a.id
        WHERE o.id = ? AND o.lease_token = ? AND n.enabled = 1
      `).bind(id, token).first<ClaimedDelivery>();
      if (!job) continue;
      let message: string;
      if (job.scheduledReportCadence !== null) {
        const snapshot: ReportSnapshot = JSON.parse(job.scheduledReportPayload!);
        message = formatScheduledReport(job.locale, job.origin, job.scheduledReportCadence, job.timeZone, snapshot);
      } else if (job.ociDimensionIncidentId !== null) {
        const digest = await db.prepare(`
          SELECT i.currency, i.opened_day AS day, COUNT(*) AS count
          FROM notification_outbox o JOIN notification_channels n ON n.kind = o.channel
          JOIN oci_cost_dimension_incidents i ON i.id = o.oci_dimension_incident_id
          JOIN cost_anomaly_notification_settings s ON s.id = 1 AND s.oci_connection_id = i.connection_id
          JOIN oci_cost_dimension_incidents member ON member.billing_account_key = i.billing_account_key
            AND member.currency = i.currency AND member.opened_day = i.opened_day
          WHERE o.id = ? AND o.lease_token = ? AND o.state = 'pending' AND n.enabled = 1 AND n.revision = ?
            AND s.enabled = 1 AND s.oci_dimension_digest_enabled = 1
          GROUP BY i.id, i.currency, i.opened_day HAVING COUNT(CASE WHEN member.resolved_at IS NULL THEN 1 END) > 0
        `).bind(id, token, job.revision).first<{ currency: string; day: string; count: number }>();
        if (!digest) {
          await db.prepare("DELETE FROM notification_outbox WHERE id = ? AND lease_token = ? AND state = 'pending'")
            .bind(id, token).run();
          continue;
        }
        message = [
          t(job.locale, 'brand.name') + ' · ' + t(job.locale, 'anomaly.ociDimensionSummary', { count: formatNumber(job.locale, digest.count) }),
          digest.currency, formatCalendarDate(job.locale, digest.day) + ' (UTC)', anomalyLink(job.origin, job.ociDimensionIncidentId)
        ].join('\n');
      } else if (job.contractReminderId !== null) {
        const reminder = await loadDeliverableContractReminder(db, id, token, job.revision, clock());
        if (!reminder) {
          await db.prepare("DELETE FROM notification_outbox WHERE id = ? AND lease_token = ? AND state = 'pending'")
            .bind(id, token).run();
          continue;
        }
        message = [
          t(job.locale, 'brand.name') + ' · ' + t(job.locale, 'contracts.renewalReminder'), webhookLabel(job.kind, reminder.name),
          formatCalendarDate(job.locale, reminder.renewalOn) + ' (UTC)',
          t(job.locale, 'contracts.cycleAmount') + ' · ' + formatAlertValue(job.locale, reminder.amount, reminder.currency, 'money'),
          job.origin + '/costs/contracts/' + encodeURIComponent(reminder.id)
        ].join('\n');
      } else if (job.alertKind==='budget_threshold' && (job.providerId==='cloudflare' || job.providerId==='vercel')) {
        const currentTime=new Date(clock());
        if (job.providerId==='vercel') vercelBudget=await vercelBudgetDeliveryAmount(db,job,id,token,currentTime);
        const amount=job.providerId==='vercel' ? vercelBudget?.amount ?? null :
          await cloudflareBudgetDeliveryAmount(db,job,id,token,currentTime);
        if (amount === null) {
          await db.prepare("DELETE FROM notification_outbox WHERE id=? AND lease_token=? AND state='pending'")
            .bind(id,token).run();
          continue;
        }
        message = deliveryMessage({...job,amount});
      } else {
        message = deliveryMessage(job);
      }
      const aimlapiOpening=job.anomalyId!==null && (job.providerId==='aimlapi' || job.metricId===aimlapiWalletCharge || job.aimlapiModelId!==null);
      if (job.scheduledReportCadence !== null) {
        const deliverable = await db.prepare(`SELECT 1 FROM notification_outbox o
          JOIN notification_channels n ON n.kind = o.channel
          JOIN scheduled_report_settings s ON s.cadence = o.scheduled_report_cadence
          WHERE o.id = ? AND o.lease_token = ? AND o.state = 'pending'
            AND n.enabled = 1 AND n.revision = ? AND s.mode = 'active'
        `).bind(id, token, job.revision).first();
        if (!deliverable) continue;
      } else if (job.anomalyId !== null && job.metricId === vercelBilledMetric) {
        if (!await canDeliverVercelOpening(db,job,id,token,new Date(clock()))) {
          await db.prepare(`DELETE FROM notification_outbox WHERE id=? AND lease_token=? AND state='pending'`).bind(id,token).run();
          continue;
        }
      } else if (job.anomalyId !== null && !aimlapiOpening && !job.moonshotProductId && !job.vercelProductId) {
        const deliverable = await db.prepare(`SELECT CASE WHEN i.github_product_id IS NOT NULL THEN EXISTS (
          SELECT 1 FROM cost_anomaly_notification_settings s JOIN connections c ON c.id=s.github_connection_id
          WHERE s.id=1 AND s.enabled=1 AND s.github_product_connection_id=c.id AND c.id=i.connection_id
            AND c.provider_id='github' AND c.status<>'paused'
        ) WHEN i.openrouter_group_kind IS NOT NULL THEN EXISTS (
          SELECT 1 FROM cost_anomaly_notification_settings s JOIN connections c ON c.id=s.openrouter_connection_id
          WHERE s.id=1 AND s.enabled=1 AND s.openrouter_group_connection_id=c.id AND c.id=i.connection_id
            AND c.provider_id='openrouter' AND c.status<>'paused'
        ) ELSE (i.metric_id<>'openai.daily_cost' OR EXISTS (
          SELECT 1 FROM cost_anomaly_notification_settings s JOIN connections c ON c.id=s.openai_connection_id
          WHERE s.id=1 AND s.enabled=1 AND c.id=i.connection_id AND c.provider_id='openai' AND c.status<>'paused'
        )) END AS monitored FROM notification_outbox o
          JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?
          JOIN cost_anomaly_incidents i ON i.id=o.anomaly_incident_id AND i.resolved_at IS NULL
          WHERE o.id=? AND o.lease_token=? AND o.state='pending'
        `).bind(job.revision,id,token).first<{monitored:number}>();
        if (!deliverable) continue;
        if (deliverable.monitored!==1) {
          await db.prepare(`DELETE FROM notification_outbox WHERE id=? AND lease_token=? AND state='pending'`).bind(id,token).run();
          continue;
        }
      }
      const { endpoint } = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, webhookContext(job.kind), job.encrypted);
      if (job.moonshotProductId && !await prepareMoonshotProductDelivery(db,job,id,token,clock)) continue;
      if (job.vercelProductId && !await prepareVercelProductDelivery(db,job,id,token,clock)) continue;
      if (aimlapiOpening && !await canDeliverAimlapiOpening(db,job,id,token,clock)) {
        await db.prepare("DELETE FROM notification_outbox WHERE id=? AND lease_token=? AND state='pending'").bind(id,token).run();
        continue;
      }
      if (vercelBudget) {
        const currentTime=new Date(clock());
        const current=vercelBudgetMonth(currentTime);
        const month=current.periodStart===vercelBudget.periodStart ? current : previousVercelBudgetMonth(currentTime);
        if (month.periodStart!==vercelBudget.periodStart || month.through!==vercelBudget.through)
          throw new Error('vercel_budget_evidence_pending');
      }
      if (job.alertKind==='budget_threshold' && job.providerId==='moonshot') {
        const budget=await moonshotBudgetDeliveryAmount(db,job,id,token,new Date(clock()));
        if (!budget) {
          await db.prepare("DELETE FROM notification_outbox WHERE id=? AND lease_token=? AND state='pending'")
            .bind(id,token).run();
          continue;
        }
        if (budget.kind==='defer') {
          await db.prepare(`UPDATE notification_outbox SET attempts=attempts-1,due_at=?,lease_token=NULL
            WHERE id=? AND lease_token=? AND state='pending'`).bind(budget.until,id,token).run();
          continue;
        }
        if (budget.kind==='cancel') {
          const checkedAt=clock();
          const {meta}=await db.prepare(`WITH ${moonshotBudgetProofCtes('?3','?4')}
            DELETE FROM notification_outbox WHERE id=?1 AND lease_token=?2 AND state='pending'
              AND ?5<?6 AND ?5<due_at AND ${moonshotBudgetProofCurrent('?4')}`)
            .bind(id,token,budget.connectionId,budget.proof,checkedAt,budget.validUntil).run();
          if (!meta.changes) throw new Error('moonshot_budget_evidence_pending');
          continue;
        }
        message=deliveryMessage({...job,amount:budget.amount});
        if (clock()>=Math.min(budget.validUntil,budget.leaseExpiresAt)) throw new Error('moonshot_budget_evidence_pending');
      }
      if (job.alertKind==='low_balance' && job.providerId==='moonshot' && job.metricId===moonshotAdminWalletMetric) {
        const deliverable = await db.prepare(`SELECT o.due_at AS leaseExpiresAt FROM notification_outbox o
          JOIN notification_channels n ON n.kind=o.channel AND n.enabled=1 AND n.revision=?3
          JOIN alerts a ON a.id=o.alert_id AND a.kind='low_balance' AND a.resolved_at IS NULL
          JOIN connections c ON c.id=a.connection_id AND c.provider_id='moonshot' AND c.status<>'paused'
          JOIN balance_alert_details d ON d.alert_id=a.id AND d.metric_id='${moonshotAdminWalletMetric}'
          JOIN balance_rules r ON r.connection_id=c.id AND r.active_alert_id=a.id AND r.notify=1
            AND r.resource_id=d.resource_id AND r.metric_id=d.metric_id AND r.currency=d.currency
          WHERE o.id=?1 AND o.lease_token=?2 AND o.state='pending' AND ${activeMoonshotBalanceEpisode('c','a','d')}
        `).bind(id,token,job.revision).first<{leaseExpiresAt:number}>();
        if (!deliverable) {
          await db.prepare("DELETE FROM notification_outbox WHERE id=? AND lease_token=? AND state='pending' AND due_at>?")
            .bind(id,token,clock()).run();
          continue;
        }
        if (deliverable.leaseExpiresAt<=clock()) continue;
      }
      if (requiresConfirmation) {
        const delivery = await deliverScheduledWebhook(job.kind, endpoint, message, request, clock);
        result = delivery.state === 'rate-limited' ? 'retry' : delivery.state;
        if (delivery.state === 'rate-limited') retryAfter = delivery.retryAfterMs;
      } else {
        result = await deliverWebhook(job.kind, endpoint, message, request);
      }
    } catch {
      // The transport handles ambiguous responses. Reads and preparation can retry before sending.
      result = 'retry';
    }

    if (result === 'rejected' && job) {
      // The revision change also cancels queued deliveries for this invalid credential.
      await db.prepare(`
        UPDATE notification_channels SET blocked = 1, enabled = 0, revision = ?
        WHERE kind = ? AND revision = ? AND EXISTS (SELECT 1 FROM notification_outbox WHERE id = ? AND lease_token = ?)
      `).bind(crypto.randomUUID(), job.kind, job.revision, id, token).run();
    } else {
      const retry = result === 'retry' && claim.attempts < maxAttempts;
      const state = retry ? 'pending' : result === 'sent' || result === 'unconfirmed' ? result : 'failed';
      const due = retry ? clock() + Math.max(backoff[claim.attempts - 1]!, retryAfter) : 0;
      await db.prepare(`
        UPDATE notification_outbox SET state = ?, due_at = ?, lease_token = NULL WHERE id = ? AND lease_token = ?
      `).bind(state, due, id, token).run();
    }
  }
}
