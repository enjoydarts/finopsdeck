import { error, fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { decryptCredentials } from '../../../../../../../packages/core/src/security.ts';
import { cardDefinitions } from './card-definitions.server';
import { t } from '$lib/i18n';
import { collectionInventory, connection, financialMetricKind, queryMetrics } from '$lib/server/data';
import { loadConnectionCostRecords } from '$lib/server/cost-records';
import { loadConnectionCapabilities } from '$lib/server/capabilities';
import { visibleCurrentCloudflareAllowanceMetric } from '$lib/server/cloudflare-allowance-evidence';
import { listQuotaWindows } from '$lib/server/quota-windows';
import { resourceList } from './resource-list.server';
import { discoverConnectionCapabilities, findProviderContract } from '$lib/providers';
import type { CapabilityKey } from '../../../../../../../packages/plugin-sdk/src/metric-definitions.ts';
import { getBackfill, historyRange, latestHistoryDate, queueBackfill } from '$lib/server/history';
import { enqueueConnection } from '$lib/server/collector';
import { replaceAnthropicKey } from '$lib/server/anthropic-key-recovery';
import { readForm } from '$lib/server/forms';
import { outboundProviders } from '$lib/server/outbound-providers';
import { lookup } from '$lib/ui/measurements';
import { providerHistoryCadence } from '../../../../../../../packages/providers/src/index.ts';
import { nanoCredential } from '../../../../../../../packages/plugin-sdk/src/nanogpt.ts';
import { moonshotAdminKey } from '../../../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import type { CollectionSource } from '../../../../../../../packages/plugin-sdk/src/types.ts';
import { cloudflareWorkersAllowanceSource } from '../../../../../../../packages/providers/cloudflare/workers-subscription.ts';
import { githubPersonalCreditsSource, githubPersonalSummarySource, isGitHubOrganizationId } from '../../../../../../../packages/providers/github/billing.ts';
import { vercelTeamBillingSource } from '../../../../../../../packages/providers/vercel/billing.ts';
import { githubPersonalLogin, githubPersonalTokenErrors, replaceGitHubPersonalToken } from '$lib/server/github-personal';
import { githubRepositoryCostConnection } from '$lib/server/github-repository-costs';

async function credentialAllowsHistory(env: Env, id: string,
  providerId: 'algolia' | 'cloudinary' | 'mistral' | 'moonshot' | 'nanogpt'): Promise<boolean> {
  const envelope = await env.DB.prepare('SELECT encrypted FROM credentials WHERE connection_id = ?').bind(id).first<string>('encrypted');
  if (!envelope) return false;
  try {
    const values = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, envelope);
    if (providerId === 'algolia') return Boolean(values.apiKey);
    if (providerId === 'mistral') return Boolean(values.apiKey) && values.mistralScope === undefined;
    if (providerId === 'moonshot') return moonshotAdminKey(values.apiKey);
    return providerId === 'cloudinary' ? Boolean(values.cloudName && !values.provisioningAccountId) :
      nanoCredential(values.apiKey ?? '') === 'inference';
  } catch {
    return false;
  }
}

async function authorizationAllowsHistory(env: Env, id: string, providerId: string): Promise<boolean> {
  if (providerId === 'algolia' || providerId === 'cloudinary' || providerId === 'mistral' ||
      providerId === 'moonshot' || providerId === 'nanogpt') return credentialAllowsHistory(env,id,providerId);
  const db = env.DB;
  const outbound = outboundProviders.get(providerId);
  return !outbound || Boolean(outbound.collectHistory || outbound.collectAuthenticatedHistory) ||
    !await db.prepare('SELECT 1 FROM outbound_oauth_grants WHERE connection_id = ?').bind(id).first();
}

type SourceLabel = 'history.billing' | 'history.analytics' | 'history.inventory' | 'providers.capabilityBalance' |
  'connections.vercelTeamScope' | 'connections.mistralFilesSource' | 'connections.mistralBatchesSource' | 'providers.capabilityQuota' |
  'connections.cloudflareR2StorageSource' | 'connections.cloudflareR2BandwidthSource';
const sourceLabels: Readonly<Record<string, Readonly<Record<string, SourceLabel>>>> = {
  cloudflare: { billing: 'history.billing', analytics: 'history.analytics', inventory: 'history.inventory',
    'r2-storage':'connections.cloudflareR2StorageSource', 'r2-bandwidth':'connections.cloudflareR2BandwidthSource',
    [cloudflareWorkersAllowanceSource]: 'providers.capabilityQuota' },
  openrouter: { credits: 'providers.capabilityBalance', activity: 'history.analytics' },
  neon: { consumption: 'history.analytics' },
  posthog: { current_spend: 'history.billing', native_usage: 'history.analytics' },
  github: { [githubPersonalSummarySource]:'history.billing', [githubPersonalCreditsSource]:'history.analytics',
    usage_summary:'history.billing', ai_credit_usage:'history.analytics' },
  vercel: { [vercelTeamBillingSource]:'connections.vercelTeamScope' },
  mistral: { 'mistral-standard-files':'connections.mistralFilesSource', 'mistral-standard-batches':'connections.mistralBatchesSource' },
  anthropic: {
    '/v1/organizations/analytics/cost': 'history.billing',
    '/v1/organizations/analytics/cost_report': 'history.billing',
    '/v1/organizations/cost_report': 'history.billing',
    '/v1/organizations/analytics/usage': 'history.analytics',
    '/v1/organizations/analytics/usage_report': 'history.analytics',
    '/v1/organizations/usage_report/messages': 'history.analytics'
  }
};

async function sourcesFor(db: D1Database,id: string, labels: Readonly<Record<string, SourceLabel>>) {
  const raw = await db.prepare('SELECT collection_sources FROM connections WHERE id = ?')
    .bind(id).first<string>('collection_sources');
  if (!raw) return [];
  try {
    return (JSON.parse(raw) as CollectionSource[]).flatMap(source => {
      const label = lookup(labels,source.id);
      return label && ['available','no_data','unavailable'].includes(source.status) ? [{ ...source,label }] : [];
    });
  } catch {
    return [];
  }
}

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const db = locals.env.DB;
  const found = await connection(db, params.id);
  if (!found) error(404, t(locals.locale, 'error.connectionNotFound'));
  const requestedPage = url.searchParams.get('databases') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(requestedPage) ? Number(requestedPage) : 1;
  const cadence: 'day' | 'month' | undefined = providerHistoryCadence(found.providerId);
  const requestedView = url.searchParams.get('view');
  const resourcePage = url.searchParams.get('resources') ?? '';
  const labels = lookup(sourceLabels,found.providerId);
  const [inventory, sources, backfill, canImport, report, evidence, hasResourceHistory, windows, legacyPostmark, githubLogin] = await Promise.all([
    found.providerId === 'cloudflare' ? collectionInventory(db, found.id, 'cloudflare.d1_storage', page) : null,
    labels ? sourcesFor(db,found.id,labels) : [],
    cadence ? getBackfill(db,found.id) : null,
    cadence ? authorizationAllowsHistory(locals.env,found.id,found.providerId) : false,
    loadConnectionCapabilities(db, found.id),
    db.prepare(`SELECT DISTINCT ${financialMetricKind} AS kind FROM metric_current m
      WHERE m.connection_id = ? AND (m.unit <> 'money' OR length(m.currency) = 3)
        AND ${visibleCurrentCloudflareAllowanceMetric}
        AND m.metric_id NOT IN ('aimlapi.visible_keys','aimlapi.key_disabled','aimlapi.auto_topup_enabled','aimlapi.auto_topup_threshold',
          'aimlapi.auto_topup_amount','aimlapi.low_balance','aimlapi.low_balance_threshold','bulksms.daily_messages_remaining','convertapi.account_active','mailtrap.accessible_accounts',
          'sendgrid.visible_subusers','sendgrid.subuser_disabled','sendgrid.account_paid','sendgrid.sender_reputation',
          'sendgrid.emails_remaining','sendgrid.subuser_credits_remaining','sendgrid.subuser_credits_unlimited',
          'searchapi.subscription_period_active','searchapi.automatic_early_renewal_enabled',
          'serpapi.plan_price','serpapi.plan_tier','serpapi.renewal_scheduled','serpapi.account_active','serpex.requests_per_second_remaining',
          'deepseek.balance_available','deepseek.model_listed','deepseek.visible_models',
          'deepseek.model_context_window_tokens','deepseek.model_max_output_tokens','siliconflow.model_listed','siliconflow.visible_model_count')`)
      .bind(found.id).all<{kind: string}>(),
    db.prepare(`SELECT EXISTS (SELECT 1 FROM collection_resources WHERE connection_id = ?1)
      OR EXISTS (SELECT 1 FROM observations WHERE connection_id = ?1 AND coverage = 'resource') AS resources,
      CASE WHEN ?2 = 'posthog' THEN EXISTS (SELECT 1 FROM observations
        WHERE connection_id = ?1 AND metric_id GLOB 'posthog.daily_usage_*') ELSE 0 END AS nativeHistory`)
      .bind(found.id,found.providerId).first<{resources:number;nativeHistory:number}>(),
    listQuotaWindows(db, { authenticated: locals.authenticated, connectionId: found.id }),
    found.providerId === 'postmark' ? db.prepare(`SELECT 1 FROM metric_current
      WHERE connection_id = ? AND resource_id = 'server' LIMIT 1`).bind(found.id).first() : null,
    found.providerId === 'github' ? githubPersonalLogin(locals.env,found.id) : null
  ]);
  const contract = findProviderContract(found.providerId);
  const declared = contract?.capabilities;
  const states = { ...discoverConnectionCapabilities(found.providerId, { observations: [], sources }) };
  const supportedByData = new Set<CapabilityKey>();
  for (const {kind} of evidence.results) {
    supportedByData.add(kind === 'limit' ? 'quotas' : kind === 'balance' ? 'balance' : kind === 'cost' ? 'billing' : 'usage');
  }
  if (hasResourceHistory?.resources || inventory?.available || windows.some((window) => window.scope === 'resource')) supportedByData.add('resources');
  if (windows.some(window => found.providerId !== 'cloudflare' || window.availability === 'available')) supportedByData.add('quotas');
  for (const key of ['billing','balance','usage','quotas','resources','historicalUsage'] as const) {
    const stored = report?.[key];
    if (stored && stored !== 'unknown') states[key] = stored;
    if (states[key] === 'unknown') {
      if (supportedByData.has(key)) states[key] = 'supported';
      else if (declared?.[key] === 'unsupported') states[key] = 'unsupported';
    }
  }
  if (found.providerId === 'posthog') {
    const nativeUsage = sources.find(source => source.id === 'native_usage');
    // Older snapshots classified monetary product readings as usage.
    states.usage = nativeUsage?.error === 'unauthorized' ? 'permission_required'
      : supportedByData.has('usage') || hasResourceHistory?.nativeHistory ? 'supported' : 'unknown';
  }
  if (githubLogin) {
    states.quotas = 'unsupported';
    states.resources = 'unsupported';
  }
  const views = { usage: states.usage === 'supported' || states.quotas === 'supported' || Boolean(hasResourceHistory?.nativeHistory),
    billing: states.billing === 'supported' || states.balance === 'supported', resources: states.resources === 'supported' };
  const view = (requestedView === 'usage' || requestedView === 'billing' || requestedView === 'resources')
    && views[requestedView] ? requestedView : 'overview';
  const usageKinds = ['counter','delta','gauge','period_total'];
  const billingKinds = ['cost','balance'];
  const kinds = view === 'billing' ? billingKinds : view === 'usage' ? usageKinds : [...usageKinds,...billingKinds];
  const [current, history, resources, costs] = await Promise.all([
    view === 'resources' ? [] : queryMetrics(db, { connectionId: found.id, kinds, financialKinds:true, limit: 500,
      ...(view === 'overview' && inventory?.available ? { excludeMetricId: 'cloudflare.d1_storage' } : {}) }),
    view === 'resources' ? [] : queryMetrics(db, { connectionId: found.id, kinds, financialKinds:true, history: true, limit: 168 }),
    view === 'resources' ? resourceList(db, found.id, /^[1-9]\d{0,5}$/.test(resourcePage) ? Number(resourcePage) : 1, found.providerId) : null,
    view === 'billing' ? loadConnectionCostRecords(db, found.id) : []
  ]);
  const wait = found.lastError === 'rate_limited' ? await db.prepare('SELECT retry_not_before FROM connections WHERE id=?')
    .bind(found.id).first<number>('retry_not_before') : null;
  const retryAt = wait && wait > Date.now() && wait < 8_640_000_000_000_000 ? new Date(wait).toISOString() : null;
  const reportSources = sources.map(source => ({ ...source, label: t(locals.locale, source.label) }));
  const organizationPrefix = 'organization-id/';
  const githubRepositoryCostAvailable = locals.authenticated && found.providerId === 'github' && found.status !== 'paused' &&
    current.some(m => m.metricId === 'github.daily_metered_cost' && m.coverage === 'account' &&
      m.source === 'api' && m.quality === 'actual' && m.completeness === 'complete' && m.unit === 'money' &&
      m.currency === 'USD' && m.resourceId.startsWith(organizationPrefix) &&
      isGitHubOrganizationId(m.resourceId.slice(organizationPrefix.length))) &&
    (await githubRepositoryCostConnection(db, found.id))?.available === true;
  return {
    awsCostExplorerAvailable: found.providerId === 'aws' && !!locals.member && locals.member.role !== 'viewer',
    cloudflareBillingAvailable: found.providerId === 'cloudflare' && found.status !== 'paused' &&
      !!locals.member && locals.member.role !== 'viewer',
    retryAt, connection: found, githubLogin, githubRepositoryCostAvailable, legacyPostmark: Boolean(legacyPostmark), cloudinaryEnvironment: found.providerId === 'cloudinary' && canImport, definitions: cardDefinitions(found.providerId, current), metrics: current, history, inventory, sources: reportSources, backfill, states, views, view, resources, windows: view === 'usage' ? windows : [], costs,
    cadence: canImport && states.historicalUsage !== 'plan_required' ? cadence : null,
    verification: found.providerId === 'fixture' ? {} : contract?.verificationByCapability ?? {},
    latestDate: latestHistoryDate(found.providerId)
  };
};

export const actions: Actions = {
  replaceGitHubPersonal: async ({locals,params,request}) => {
    const submitted = (await readForm(request,locals.locale)).get('apiKey');
    if (typeof submitted !== 'string' || !submitted.trim() || submitted.length > 4096) {
      return fail(400,{error:'error.missingCredential' as const});
    }
    const outcome = await replaceGitHubPersonalToken(locals.env,params.id,submitted.trim());
    if (outcome === 'not_found') return fail(404,{error:'error.connectionNotFound' as const});
    if (outcome === 'conflict') return fail(409,{error:'error.conflict' as const});
    if (outcome !== 'updated') {
      const {status,error} = githubPersonalTokenErrors[outcome];
      return fail(status,{error});
    }
    await enqueueConnection(locals.env,params.id);
    return {success:'connections.githubPersonalKeyUpdated' as const};
  },
  replaceAnthropic: async ({locals,params,request}) => {
    const submitted = (await readForm(request,locals.locale)).get('apiKey');
    if (typeof submitted !== 'string' || !submitted.trim() || submitted.length > 4096) {
      return fail(400,{error:'error.missingCredential' as const});
    }
    const outcome = await replaceAnthropicKey(locals.env,params.id,submitted.trim());
    switch (outcome) {
      case 'not_found': return fail(404,{error:'error.connectionNotFound' as const});
      case 'denied': return fail(403,{error:'connections.anthropicReportingAccess' as const});
      case 'throttled': return fail(429,{error:'connections.failedRateLimit' as const});
      case 'unavailable': return fail(502,{error:'connections.failedUpstream' as const});
      case 'different_organization': return fail(409,{error:'connections.anthropicOrganizationUnconfirmed' as const});
      case 'conflict': return fail(409,{error:'error.conflict' as const});
      case 'updated':
        await enqueueConnection(locals.env,params.id);
        return {success:'connections.anthropicKeyUpdated' as const};
    }
  },
  history: async ({locals,params,request}) => {
    const { DB } = locals.env;
    const found = await connection(DB,params.id);
    if (!found) return fail(404,{error:'error.connectionNotFound' as const});
    if ((await loadConnectionCapabilities(DB,found.id))?.historicalUsage === 'plan_required') {
      return fail(409,{error:'providerDashboard.plan' as const});
    }
    const form = await readForm(request,locals.locale);
    const range = historyRange(form.get('from'),form.get('to'),found.providerId);
    if (!range || !await authorizationAllowsHistory(locals.env,found.id,found.providerId)) {
      return fail(400,{error:'history.invalidRange' as const});
    }
    if (!await queueBackfill(DB,found.id,range)) return fail(409,{error:'error.conflict' as const});
    await enqueueConnection(locals.env,found.id);
    return {success:'history.queued' as const};
  },
  cancelHistory: async ({locals,params}) => {
    const { meta } = await locals.env.DB.prepare(`
      UPDATE connection_backfills SET status='canceled', last_error=NULL WHERE connection_id=? AND status='pending'
    `).bind(params.id).run();
    if (!meta.changes) return fail(409,{error:'error.conflict' as const});
    return {success:'history.canceled' as const};
  }
};
