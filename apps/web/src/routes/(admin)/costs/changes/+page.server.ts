import { z } from 'zod';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { t } from '$lib/i18n';
import { costChangeConnectionProviders, costChangePeriods, costChangeProviders, loadCostChanges, loadFocusedCostChanges } from '$lib/server/cost-changes';
import { providerConnections } from '$lib/server/data';
import { loadConnectionCapabilities } from '$lib/server/capabilities';
import { providerHistoryCadence } from '../../../../../../../packages/providers/src/index.ts';
import { githubCostComparisonConnections } from '$lib/server/github-manual-cost-comparison';
import { listOpenAiCostArchives } from '$lib/server/openai-cost-archive';
import { hasWorkspacePermission } from '$lib/server/workspace-permissions';

export const load: PageServerLoad = async ({ locals, url }) => {
  const requestedProvider = url.searchParams.get('provider');
  const requestedPeriods = url.searchParams.getAll('period');
  const requestedPeriod = requestedPeriods[0];
  const provider = costChangeProviders.find((option) => option === requestedProvider) ?? 'oci';
  const period = costChangePeriods.find((option) => option === requestedPeriod) ?? 'day';
  const { displayCurrency } = locals.settings;
  const currency = url.searchParams.get('currency') ?? '';
  const dimension = url.searchParams.get('dimension');
  const requestedConnections = url.searchParams.getAll('connectionId');
  const requestedConnection = z.uuid().safeParse(requestedConnections[0]);
  const requestedArchives = url.searchParams.getAll('openAiArchiveId');
  const requestedPreviousArchives = url.searchParams.getAll('openAiPreviousArchiveId');
  const canReadArchives = hasWorkspacePermission(locals.member?.role, 'admin');
  let openAiArchiveId: string | undefined;
  let openAiPreviousArchiveId: string | undefined;
  if (requestedArchives.length || requestedPreviousArchives.length) {
    if (!canReadArchives) error(403, t(locals.locale, 'error.forbidden'));
    const archiveId = z.uuidv4().safeParse(requestedArchives[0]);
    const previousArchiveId = z.uuidv4().optional().safeParse(requestedPreviousArchives[0] || undefined);
    if (provider !== 'openai' || url.searchParams.getAll('provider').length !== 1 ||
      requestedConnections.length !== 1 || !requestedConnection.success ||
      requestedPeriods.length > 1 || (requestedPeriod !== undefined && requestedPeriod !== period) ||
      requestedArchives.length !== 1 || requestedPreviousArchives.length > 1 || !archiveId.success || !previousArchiveId.success) {
      error(400, t(locals.locale, 'error.invalidForm'));
    }
    openAiArchiveId = archiveId.data.toLowerCase();
    openAiPreviousArchiveId = previousArchiveId.data?.toLowerCase();
    if (openAiArchiveId === openAiPreviousArchiveId) error(400, t(locals.locale, 'error.invalidForm'));
  }
  const oci = provider === 'oci';
  if (oci && requestedConnections.length > 0 && (requestedConnections.length !== 1 || !requestedConnection.success)) {
    error(400, t(locals.locale, 'error.invalidForm'));
  }
  const openRouter = provider === 'openrouter';
  const moonshot = provider === 'moonshot';
  const vercel = provider === 'vercel';
  const aimlapi = provider === 'aimlapi';
  const validateOwnedConnection = openRouter || moonshot || vercel || aimlapi;
  const invalidConnectionParameter = (provider === 'github' || validateOwnedConnection) && requestedConnections.length > 0 &&
    (requestedConnections.length !== 1 || !requestedConnection.success);
  const selectableConnection = costChangeConnectionProviders.has(provider);
  const connectionId = selectableConnection && requestedConnection.success && !invalidConnectionParameter
    ? requestedConnection.data.toLowerCase() : null;
  const now = new Date();
  const accounts = provider === 'github' ? githubCostComparisonConnections(locals.env.DB,now.toISOString()).then(result=>result.accounts)
    : selectableConnection ? providerConnections(locals.env.DB,provider)
      .then(connections => aimlapi ? connections.filter(connection => connection.status !== 'paused') : connections) : Promise.resolve([]);
  const invalidConnection = invalidConnectionParameter ||
    (validateOwnedConnection && connectionId !== null && !(await accounts).some(account => account.id === connectionId));
  const options = { displayCurrency, providers: costChangeProviders, periods: costChangePeriods,
    connectionId: invalidConnection ? null : connectionId, selectableConnection, invalidConnection };
  if (invalidConnection) {
    const connections = await accounts;
    const report = { provider, period, state:'no_connection' as const, windows:null, connection:null, comparisons:[], gaps:[], fx:undefined,
      reportingTimeZone: moonshot ? 'Asia/Shanghai' as const : vercel ? 'America/Los_Angeles' as const : aimlapi ? 'UTC' as const : undefined };
    return { ...options, report, connections:connections.map(({id,label,status})=>({id,label,status})), focus:null, archiveOptions:null, ociHistoryHref:null };
  }
  async function ociHistoryHref(
    report: Pick<Awaited<ReturnType<typeof loadCostChanges>>,'state'|'connection'|'windows'|'gaps'>,
    connections: readonly {id:string;status:string}[]
  ) {
    const id = report.connection?.id;
    if (!oci || !id || !report.windows || (report.state !== 'unavailable' && !report.gaps.length) ||
      !connections.some(connection => connection.id === id && connection.status !== 'paused') ||
      !hasWorkspacePermission(locals.member?.role,'admin') || !providerHistoryCadence('oci')) return null;
    const capabilities = await loadConnectionCapabilities(locals.env.DB,id);
    if (capabilities?.historicalUsage === 'plan_required') return null;
    return '/connections/' + encodeURIComponent(id) + '#history-import-title';
  }
  if (openAiArchiveId === undefined && period === 'monthToDate' && /^[A-Z]{3}$/.test(currency) &&
    (dimension === 'projects' || dimension === 'services' &&
      (provider === 'oci' || provider === 'cloudflare' || provider === 'github' || openRouter || vercel || moonshot))) {
    const [{ detailState, ...report },connections] = await Promise.all([
      loadFocusedCostChanges(locals.env.DB, { provider, period, currency, dimension, connectionId:connectionId ?? undefined, now }),accounts
    ]);
    return { ...options, report, connections:connections.map(({id,label,status})=>({id,label,status})),
      focus: { currency, dimension, state: detailState } as const, archiveOptions:null, ociHistoryHref:await ociHistoryHref(report,connections) };
  }
  const [report,connections] = await Promise.all([
    loadCostChanges(locals.env.DB, {
      provider, period, displayCurrency, connectionId:connectionId ?? undefined, now, openAiArchiveId, openAiPreviousArchiveId
    }), accounts
  ]);
  const archiveOptions = canReadArchives && provider === 'openai' && report.connection
    ? {
      connectionId: report.connection.id,
      selectedId: openAiArchiveId ?? null,
      previousSelectedId: openAiPreviousArchiveId ?? null,
      archives: await listOpenAiCostArchives(locals.env.DB, report.connection.id).catch(() => {
        console.warn('OpenAI cost archive list unavailable');
        return null;
      })
    } : null;
  return { ...options, report, connections:connections.map(({id,label,status})=>({id,label,status})), focus:null, archiveOptions,
    ociHistoryHref:await ociHistoryHref(report,connections) };
};
