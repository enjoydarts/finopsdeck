import { instant, ProviderError, type CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';

const invoiceTotal = 'posthog.invoice_total';
const invoiceResourceId = /^invoice\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const organizationUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

interface PosthogInvoiceScope {
  id: string;
  key: string;
}

interface SnapshotJob {
  connectionId: string;
  generation: number;
  leaseToken: string;
}

export async function posthogInvoiceScope(credentials: Record<string,string>): Promise<PosthogInvoiceScope> {
  const region = credentials.region;
  const organization = credentials.organizationUuid?.toLowerCase();
  if ((region !== 'eu' && region !== 'us') || !organization || !organizationUuid.test(organization)) {
    throw new ProviderError('invalid_credentials');
  }
  const id = region + '/' + organization;
  return {id,key:await accountKey('posthog',id)};
}

export function posthogSnapshotCommit<T extends SnapshotJob>(db: D1Database, job: T, processingUntil: number) {
  const leaseToken = crypto.randomUUID();
  const now = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  // Only the first statement of the atomic batch can issue this token.
  const begin = db.prepare(`UPDATE connections SET lease_token = ?
    WHERE id = ? AND generation = ? AND lease_token = ? AND provider_id = 'posthog' AND status <> 'paused'
      AND processing_until = ? AND lease_until > ${now} AND processing_until > ${now}`)
    .bind(leaseToken,job.connectionId,job.generation,job.leaseToken,processingUntil);
  return {begin,job:{...job,leaseToken}};
}

export function posthogInvoiceMetric(metricSql: string) {
  return `${metricSql} IN ('${invoiceTotal}','posthog.invoice_amount_due','posthog.invoice_amount_paid')`;
}

export function posthogInvoiceNotVoided(billingAccountKeySql: string, resourceIdSql: string) {
  return `NOT EXISTS (SELECT 1 FROM posthog_void_invoices AS void_invoice
    WHERE void_invoice.billing_account_key = ${billingAccountKeySql}
      AND void_invoice.invoice_resource_id = ${resourceIdSql})`;
}

export function activePosthogInvoice(alias: string) {
  return `(${alias}.metric_id <> '${invoiceTotal}' OR ${posthogInvoiceNotVoided(alias + '.billing_account_key',alias + '.resource_id')})`;
}

export function activePosthogInvoiceResource(alias: string) {
  return `(${alias}.resource_id NOT GLOB 'invoice/*' OR NOT EXISTS (
    SELECT 1 FROM cost_records AS posthog_invoice
    WHERE posthog_invoice.connection_id = ${alias}.connection_id
      AND posthog_invoice.resource_id = ${alias}.resource_id
      AND posthog_invoice.metric_id = '${invoiceTotal}'
      AND NOT (${posthogInvoiceNotVoided('posthog_invoice.billing_account_key','posthog_invoice.resource_id')})
  ))`;
}

export function activePosthogInvoiceMetric(alias: string) {
  return `(NOT (${posthogInvoiceMetric(alias + '.metric_id')}) OR ${activePosthogInvoiceResource(alias)})`;
}

export function posthogVoidInvoiceWrites(db: D1Database, job: SnapshotJob,
  page: CollectionPage, scope: PosthogInvoiceScope, observedAt: string) {
  const withdrawals = page.withdrawnCosts;
  if (page.sources?.find(source => source.id === 'invoices')?.status !== 'available' ||
      !withdrawals?.length || withdrawals.length > 400 || withdrawals.some(withdrawal =>
        withdrawal.metricId !== invoiceTotal || withdrawal.billingAccountId !== scope.id ||
        !invoiceResourceId.test(withdrawal.resourceId))) return [];
  const ids = withdrawals.map(withdrawal => withdrawal.resourceId);
  if (new Set(ids).size !== ids.length) return [];

  // Four validated pages of at most 100 bounded IDs fit in one D1 bind value.
  return [db.prepare(`INSERT INTO posthog_void_invoices (billing_account_key,invoice_resource_id,first_observed_at)
    SELECT ?, invoice.value, ? FROM connections c CROSS JOIN json_each(?) invoice
    WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.provider_id = 'posthog' AND c.status <> 'paused'
    ON CONFLICT (billing_account_key,invoice_resource_id) DO NOTHING`)
    .bind(scope.key,instant(observedAt),JSON.stringify(ids),job.connectionId,job.generation,job.leaseToken)];
}
