import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { isGitHubProductFocusId, isMoonshotProductId, isVercelProductId } from '$lib/cost-anomaly-links';
import type { Actions, PageServerLoad } from './$types';
import { loadMeasurements } from '$lib/server/measurements';
import { loadDashboardFilterState } from '$lib/server/dashboard-filters';
import { loadDashboardProjectCosts } from '$lib/server/dashboard-project-costs';
import { addDisplayConversions } from '$lib/server/fx';
import { loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';
import { loadBalanceForecasts } from '$lib/server/balance-forecasts';
import { loadCurrentCostAnomalies } from '$lib/server/cost-anomalies';
import { aimlapiAnomalyEarliestDate, aimlapiCostAnomalyDate, loadAimlapiCostAnomalies } from '$lib/server/aimlapi-cost-anomalies';
import { loadOciCostAnomalies } from '$lib/server/oci-cost-anomalies';
import { cloudflareCostAnomalyDate, loadCloudflareCostAnomalies } from '$lib/server/cloudflare-cost-anomalies';
import { githubPersonalCostAnomalyDate, loadGitHubCostAnomalies } from '$lib/server/github-personal-cost-anomalies';
import { githubCostComparisonConnections } from '$lib/server/github-manual-cost-comparison';
import { moonshotCostAnomalyDate, loadMoonshotCostAnomalies } from '$lib/server/moonshot-cost-anomalies';
import { openRouterCostAnomalyDate, loadOpenRouterCostAnomalies } from '$lib/server/openrouter-cost-anomalies';
import { vercelCostAnomalyDate, loadVercelCostAnomalies } from '$lib/server/vercel-cost-anomalies';
import { hasWorkspacePermission } from '$lib/server/workspace-permissions';
import { connection, providerConnections } from '$lib/server/data';
import { connectionLimit } from '$lib/server/connection-limit';
import { loadConnectionCapabilities } from '$lib/server/capabilities';
import { historyRange } from '$lib/server/history';
import { countForecastDays, shiftForecastDate } from '$lib/server/forecast-sample-model';
import { acknowledgeCostAnomaly, loadCostAnomalyIncidentPage, readIncidentCursor } from '$lib/server/cost-anomaly-incidents';
import { readForm } from '$lib/server/forms';
import { readForecastScope } from '$lib/server/forecast-scope';
import { minimumBaselineDays } from '../../../../../../packages/pricing/src/anomalies.ts';

async function loadCloudflarePanel(db: D1Database, params: URLSearchParams, now: Date) {
  const intent = params.getAll('cloudflareAnomaly');
  if (!intent.includes('1')) return null;

  const connectionValues = params.getAll('cloudflareConnection');
  const scope = z.uuid().safeParse(connectionValues[0]);
  const selected = connectionValues.length === 1 && scope.success ? scope.data.toLowerCase() : undefined;
  const dateValues = params.getAll('cloudflareDate');
  const date = dateValues.length <= 1 ? cloudflareCostAnomalyDate(dateValues[0],now) : null;
  const latestDate = cloudflareCostAnomalyDate(undefined,now)!;
  const invalid: 'scope' | 'date' | null = intent.length !== 1 || (connectionValues.length > 0 && !selected) ? 'scope'
    : date === null ? 'date' : null;
  const report = !invalid && date !== null
    ? await loadCloudflareCostAnomalies(db,now,{connectionId:selected,date}) : null;
  const accounts = invalid === 'scope' || selected || report?.state === 'ambiguous_scope'
    ? await providerConnections(db,'cloudflare') : [];
  const needsScope = invalid === 'scope' || (report?.state === 'no_connection' && Boolean(selected));
  const choices = needsScope || accounts.length > 1 ? accounts.map(({id,label}) => ({id,label})) : [];
  let historyHref: string | null = null;
  if (report?.connection && historyRange(report.date,report.date,'cloudflare',now.getTime()) &&
    (report.state === 'unavailable' || report.series.some(({receiptState,assessment}) =>
      receiptState === 'unverified' || receiptState === 'missing' || assessment.reason === 'insufficient_baseline'))) {
    const account = accounts.find(({id}) => id === report.connection?.id) ?? await connection(db,report.connection.id);
    if (account && account.status !== 'paused') {
      const capabilities = await loadConnectionCapabilities(db,account.id);
      if (capabilities?.historicalUsage !== 'plan_required') {
        historyHref = '/connections/' + encodeURIComponent(account.id) + '#history-import-title';
      }
    }
  }
  return {report,date,latestDate,invalid,choices,selected,historyHref};
}

async function loadOpenRouterPanel(db: D1Database, params: URLSearchParams, now: Date,
  connections: () => ReturnType<typeof providerConnections>) {
  const intent = params.getAll('openrouterAnomaly');
  if (!intent.includes('1')) return null;

  const {selected,invalid: invalidConnection} = readForecastScope(params,'openrouterConnection');
  const dateValues = params.getAll('openrouterDate');
  const date = dateValues.length <= 1 ? openRouterCostAnomalyDate(dateValues[0],now) : null;
  const latestDate = openRouterCostAnomalyDate(undefined,now)!;
  const invalid = intent.length !== 1 || invalidConnection ? 'scope' as const : date === null ? 'date' as const : null;
  const [accounts,report] = await Promise.all([
    connections(),
    !invalid && date !== null ? loadOpenRouterCostAnomalies(db,now,{connectionId:selected,date}) : null
  ]);
  const choices = accounts.map(({id,label}) => ({id,label}));
  const account = accounts.find(({id}) => id === report?.connection?.id);
  let historyHref: string | null = null;
  if (account && account.status !== 'paused' && report &&
    historyRange(report.date,report.date,'openrouter',now.getTime()) &&
    report.series.some(({receiptState,assessment,details}) => receiptState === 'missing' || receiptState === 'unverified' ||
      assessment.reason === 'insufficient_baseline' || details.state === 'unavailable' ||
      (details.state === 'ready' && (!details.providers || !details.models))) &&
    (await loadConnectionCapabilities(db,account.id))?.historicalUsage !== 'plan_required') {
    historyHref = '/connections/' + encodeURIComponent(account.id) + '#history-import-title';
  }
  return {report,date,latestDate,invalid,choices,selected:selected ?? report?.connection?.id,historyHref};
}

async function loadAimlapiPanel(db: D1Database, params: URLSearchParams, now: Date,
  canImportHistory: boolean, connections: () => ReturnType<typeof providerConnections>) {
  const intent = params.getAll('aimlapiAnomaly');
  if (!intent.includes('1')) return null;

  const {selected,invalid: invalidConnection} = readForecastScope(params,'aimlapiAnomalyConnection');
  const dateValues = params.getAll('aimlapiAnomalyDate');
  const date = dateValues.length <= 1 ? aimlapiCostAnomalyDate(dateValues[0],now) : null;
  const earliestDate = aimlapiAnomalyEarliestDate(now);
  const latestDate = aimlapiCostAnomalyDate(undefined,now)!;
  const invalid = intent.length !== 1 || invalidConnection ? 'scope' as const : date === null ? 'date' as const : null;
  const [accounts,report] = await Promise.all([
    connections(),
    !invalid && date !== null ? loadAimlapiCostAnomalies(db,now,{connectionId:selected,date}) : null
  ]);
  const activeAccounts = accounts.filter(({status}) => status !== 'paused');
  const choices = activeAccounts.map(({id,label}) => ({id,label}));
  const account = activeAccounts.find(({id}) => id === report?.connection?.id);
  let historyHref: string | null = null;
  if (canImportHistory && account && report?.state === 'assessed' &&
    report.series.some(({receiptState,assessment,modelAnomalies}) => {
      if ((receiptState !== 'comparable' || modelAnomalies.state === 'unavailable') &&
        historyRange(report.date,report.date,'aimlapi',now.getTime())) return true;
      if (assessment.reason !== 'insufficient_baseline') return false;
      const lastBaselineDate = shiftForecastDate(assessment.baseline.end,-1);
      const importable = historyRange(assessment.baseline.start,lastBaselineDate,'aimlapi',now.getTime());
      return importable !== null && countForecastDays(importable.first,importable.last) + 1 >= minimumBaselineDays;
    })) {
    const historicalUsage = (await loadConnectionCapabilities(db,account.id))?.historicalUsage;
    if (historicalUsage === undefined || historicalUsage === 'unknown' || historicalUsage === 'supported') {
      historyHref = '/connections/' + encodeURIComponent(account.id) + '#history-import-title';
    }
  }
  return {report,date,earliestDate,latestDate,invalid,choices,selected:selected ?? report?.connection?.id,historyHref};
}

async function loadMoonshotPanel(db: D1Database, params: URLSearchParams, now: Date) {
  const intent = params.getAll('moonshotAnomaly');
  if (!intent.includes('1')) return null;

  const {selected,invalid: invalidConnection} = readForecastScope(params,'moonshotConnection');
  const dateValues = params.getAll('moonshotDate');
  const date = dateValues.length <= 1 ? moonshotCostAnomalyDate(dateValues[0],now) : null;
  const products = params.getAll('moonshotProduct');
  const focusedProduct = products.length===1 && isMoonshotProductId(products[0]!) ? products[0] : undefined;
  const latestDate = moonshotCostAnomalyDate(undefined,now)!;
  const invalid = intent.length !== 1 || invalidConnection || (products.length>0 && !focusedProduct) ? 'scope' as const
    : date === null ? 'date' as const : null;
  const [accounts,report] = await Promise.all([
    db.prepare(`SELECT id,label,status FROM connections WHERE provider_id='moonshot'
      ORDER BY label COLLATE NOCASE,id LIMIT ?`).bind(connectionLimit)
      .all<{id:string;label:string;status:string}>().then(result => result.results),
    !invalid && date !== null ? loadMoonshotCostAnomalies(db,now,{connectionId:selected,date,focusedProduct}) : null
  ]);
  const choices = accounts.map(({id,label}) => ({id,label}));
  const account = accounts.find(({id}) => id === report?.connection?.id);
  let historyHref: string | null = null;
  if (report && account && account.status !== 'paused' &&
    historyRange(report.date,report.date,'moonshot',now.getTime()) &&
    (report.state === 'unavailable' || report.series.some(({receiptState,assessment}) =>
      receiptState === 'missing' || receiptState === 'withdrawn' || assessment.reason === 'insufficient_baseline'))) {
    const capabilities = await loadConnectionCapabilities(db,account.id);
    if (capabilities?.historicalUsage === 'supported' ||
      (report.sourceRef && (!capabilities || capabilities.historicalUsage === 'unknown'))) {
      historyHref = '/connections/' + encodeURIComponent(account.id) + '#history-import-title';
    }
  }
  return {report,date,latestDate,invalid,choices,selected:selected ?? report?.connection?.id,historyHref};
}

async function loadGitHubPanel(db: D1Database, params: URLSearchParams, now: Date,
  comparisonConnections: () => ReturnType<typeof githubCostComparisonConnections>) {
  const intent = params.getAll('githubAnomaly');
  if (!intent.includes('1')) return null;

  const {selected,invalid: invalidConnection} = readForecastScope(params,'githubConnection');
  const dateValues = params.getAll('githubDate');
  const productValues = params.getAll('githubProduct');
  const focusedProduct = productValues[0];
  const invalidProduct = productValues.length > 1 || (focusedProduct !== undefined && !isGitHubProductFocusId(focusedProduct));
  const date = dateValues.length <= 1 ? githubPersonalCostAnomalyDate(dateValues[0],now) : null;
  const latestDate = githubPersonalCostAnomalyDate(undefined,now)!;
  const invalid = intent.length !== 1 || invalidConnection || invalidProduct ? 'scope' as const : date === null ? 'date' as const : null;
  const [{accounts},report] = await Promise.all([
    comparisonConnections(),
    !invalid && date !== null ? loadGitHubCostAnomalies(db,now,{connectionId:selected,date,focusedProduct}) : null
  ]);
  const choices = accounts.map(({id,label}) => ({id,label}));
  const account = report?.connection;
  if (account && !choices.some(({id}) => id === account.id)) choices.push(account);
  return {report,date,latestDate,invalid,choices,selected:selected ?? report?.connection?.id};
}

async function loadVercelPanel(db: D1Database, params: URLSearchParams, now: Date,
  canImportHistory: boolean, connections: () => ReturnType<typeof providerConnections>) {
  const intent = params.getAll('vercelAnomaly');
  if (!intent.includes('1')) return null;

  const {selected,invalid: invalidConnection} = readForecastScope(params,'vercelConnection');
  const dateValues = params.getAll('vercelDate');
  const date = dateValues.length <= 1 ? vercelCostAnomalyDate(dateValues[0],now) : null;
  const latestDate = vercelCostAnomalyDate(undefined,now)!;
  const products = params.getAll('vercelProduct');
  const focusedProduct = products.length===1 && isVercelProductId(products[0]!) ? products[0] : undefined;
  const invalid = intent.length !== 1 || invalidConnection || (products.length>0 && !focusedProduct) ? 'scope' as const
    : date === null ? 'date' as const : null;
  const [accounts,report] = await Promise.all([
    connections(),
    !invalid && date !== null ? loadVercelCostAnomalies(db,now,{connectionId:selected,date,focusedProduct}) : null
  ]);
  const choices = accounts.map(({id,label}) => ({id,label}));
  const account = accounts.find(({id}) => id === report?.connection?.id);
  let historyHref: string | null = null;
  if (canImportHistory && account && account.status !== 'paused' && report?.state === 'assessed' &&
    report.series.some(({receiptState,assessment,products}) => {
      if (receiptState === 'comparable' && (products.state==='unavailable' ||
          (products.state==='assessed' && products.usableDays<minimumBaselineDays))) {
        return historyRange(assessment.baseline.start,report.date,'vercel',now.getTime());
      }
      if (receiptState === 'missing' || receiptState === 'unclassified') {
        return historyRange(report.date,report.date,'vercel',now.getTime());
      }
      if (assessment.reason !== 'insufficient_baseline') return false;
      const lastBaselineDate = new Date(Date.parse(assessment.baseline.end) - 86_400_000).toISOString().slice(0,10);
      return historyRange(assessment.baseline.start,lastBaselineDate,'vercel',now.getTime());
    })) {
    const historicalUsage = (await loadConnectionCapabilities(db,account.id))?.historicalUsage;
    if (historicalUsage === undefined || historicalUsage === 'unknown' || historicalUsage === 'supported') {
      historyHref = '/connections/' + encodeURIComponent(account.id) + '#history-import-title';
    }
  }
  return {report,date,latestDate,invalid,choices,selected:selected ?? report?.connection?.id,historyHref};
}

export const load: PageServerLoad = async ({ locals, url }) => {
  const { DB } = locals.env;
  const filterState = await loadDashboardFilterState(DB, url.searchParams);
  const historical = Boolean(url.searchParams.get('from') || url.searchParams.get('to'));
  const showCurrent = !filterState.active && !filterState.invalid && !historical;
  const scope = z.uuid().safeParse(url.searchParams.get('ociConnection'));
  const { selected: forecastConnection, invalid: invalidForecastConnection } = readForecastScope(url.searchParams, 'forecastConnection');
  const openaiForecastScope = readForecastScope(url.searchParams, 'openaiForecastConnection');
  const anthropicForecastScope = readForecastScope(url.searchParams, 'anthropicForecastConnection');
  const cloudflareForecastScope = readForecastScope(url.searchParams, 'cloudflareForecastConnection');
  const moonshotForecastScope = readForecastScope(url.searchParams, 'moonshotForecastConnection');
  const githubForecastScope = readForecastScope(url.searchParams, 'githubForecastConnection');
  const openrouterForecastScope = readForecastScope(url.searchParams, 'openrouterForecastConnection');
  const vercelForecastScope = readForecastScope(url.searchParams, 'vercelForecastConnection');
  const aimlapiForecastScope = readForecastScope(url.searchParams, 'aimlapiForecastConnection');
  const linkedIncident = z.uuid().safeParse(url.searchParams.get('incident'));
  const incidentCursor = historical ? undefined : readIncidentCursor(url.searchParams.get('incidentCursor'));
  const requestedIncidentPage = Number(url.searchParams.get('incidentPage') ?? 1);
  const incidentPage = incidentCursor && Number.isSafeInteger(requestedIncidentPage) && requestedIncidentPage >= 1
    ? requestedIncidentPage : 1;
  const ociConnection = scope.success ? scope.data.toLowerCase() : undefined;
  const now = new Date();
  let githubAccounts: ReturnType<typeof githubCostComparisonConnections> | undefined;
  const githubComparisonConnections = () => githubAccounts ??= githubCostComparisonConnections(DB,now.toISOString());
  let openrouterAccounts: ReturnType<typeof providerConnections> | undefined;
  const openrouterConnections = () => openrouterAccounts ??= providerConnections(DB,'openrouter');
  let vercelAccounts: ReturnType<typeof providerConnections> | undefined;
  const vercelConnections = () => vercelAccounts ??= providerConnections(DB,'vercel');
  let aimlapiAccounts: ReturnType<typeof providerConnections> | undefined;
  const aimlapiConnections = () => aimlapiAccounts ??= providerConnections(DB,'aimlapi');
  const canImportHistory = hasWorkspacePermission(locals.member?.role,'admin');
  const [data, projectCosts, forecasts, anomalies, ociAnomalies, incidentList, balanceForecasts,
    cloudflarePanel, openrouterPanel, moonshotPanel, githubPanel, vercelPanel, aimlapiPanel] = await Promise.all([
    loadMeasurements(DB, locals.settings.timeZone, url.searchParams, 'costs', filterState),
    filterState.filters.project && !filterState.invalid
      ? loadDashboardProjectCosts(DB,filterState,url.searchParams,locals.settings.timeZone,now) : null,
    showCurrent ? loadMonthlyForecastWithContracts(DB, {
      now, ociConnectionId: invalidForecastConnection ? null : forecastConnection,
      openaiConnectionId: openaiForecastScope.invalid ? null : openaiForecastScope.selected,
      anthropicConnectionId: anthropicForecastScope.invalid ? null : anthropicForecastScope.selected,
      cloudflareConnectionId: cloudflareForecastScope.invalid ? null : cloudflareForecastScope.selected,
      moonshotConnectionId: moonshotForecastScope.invalid ? null : moonshotForecastScope.selected,
      githubConnectionId: githubForecastScope.invalid ? null : githubForecastScope.selected,
      openrouterConnectionId: openrouterForecastScope.invalid ? null : openrouterForecastScope.selected,
      vercelConnectionId: vercelForecastScope.invalid ? null : vercelForecastScope.selected,
      aimlapiConnectionId: aimlapiForecastScope.invalid ? null : aimlapiForecastScope.selected
    }) : null,
    showCurrent ? loadCurrentCostAnomalies(DB,now) : null,
    showCurrent || (!historical && ociConnection) ? loadOciCostAnomalies(DB,now,ociConnection) : null,
    showCurrent || (!historical && linkedIncident.success) ? loadCostAnomalyIncidentPage(DB,20,
      linkedIncident.success ? linkedIncident.data.toLowerCase() : undefined,incidentCursor)
      : {items:[],previousKey:null,nextKey:null},
    showCurrent ? loadBalanceForecasts(DB) : null,
    loadCloudflarePanel(DB,url.searchParams,now),
    loadOpenRouterPanel(DB,url.searchParams,now,openrouterConnections),
    loadMoonshotPanel(DB,url.searchParams,now),
    loadGitHubPanel(DB,url.searchParams,now,githubComparisonConnections),
    loadVercelPanel(DB,url.searchParams,now,canImportHistory,vercelConnections),
    loadAimlapiPanel(DB,url.searchParams,now,canImportHistory,aimlapiConnections)
  ]);
  const showAnomalyChoices = ociAnomalies && (ociConnection || ociAnomalies.state === 'ambiguous_scope');
  const showForecastChoices = forecasts && (forecastConnection || invalidForecastConnection || forecasts.ociCoverage.state === 'ambiguous_scope');
  const openaiState = forecasts?.openaiCoverage.state;
  const showOpenaiChoices = openaiState &&
    (openaiForecastScope.selected || openaiForecastScope.invalid || openaiState === 'ambiguous_scope');
  const anthropicState = forecasts?.anthropicCoverage.state;
  const showAnthropicChoices = anthropicState &&
    (anthropicForecastScope.selected || anthropicForecastScope.invalid || anthropicState === 'ambiguous_scope');
  const cloudflareCoverage = forecasts?.cloudflareCoverage;
  const cloudflareState = cloudflareCoverage?.state;
  const showCloudflareChoices = cloudflareCoverage &&
    (cloudflareForecastScope.selected || cloudflareForecastScope.invalid || cloudflareState === 'ambiguous_scope');
  const moonshotState = forecasts?.moonshotCoverage.state;
  const showMoonshotChoices = moonshotState &&
    (moonshotForecastScope.selected || moonshotForecastScope.invalid ||
      moonshotState === 'ambiguous_scope' || moonshotState === 'too_many');
  const githubState = forecasts?.githubCoverage.state;
  const showGitHubChoices = forecasts && !forecasts.truncated &&
    (githubForecastScope.selected || githubForecastScope.invalid || githubState === 'ambiguous_scope');
  const openrouterCoverage = forecasts?.openrouterCoverage;
  const showOpenRouterChoices = forecasts && !forecasts.truncated &&
    (openrouterForecastScope.selected || openrouterForecastScope.invalid || openrouterCoverage?.state === 'ambiguous_scope');
  const showVercelChoices = forecasts && !forecasts.truncated &&
    (vercelForecastScope.selected || vercelForecastScope.invalid || forecasts.vercelCoverage.state === 'ambiguous_scope');
  const aimlapiCoverage = forecasts?.aimlapiCoverage;
  const showAimlapiChoices = aimlapiForecastScope.selected || aimlapiForecastScope.invalid || aimlapiCoverage?.state === 'ambiguous_scope';
  const [ociAccounts, openaiAccounts, anthropicAccounts, cloudflareAccounts, moonshotAccounts, githubForecastAccounts,
    openrouterForecastAccounts, vercelForecastAccounts, aimlapiForecastAccounts] = await Promise.all([
    showAnomalyChoices || showForecastChoices ? providerConnections(DB,'oci') : [],
    showOpenaiChoices ? providerConnections(DB,'openai') : [],
    showAnthropicChoices ? providerConnections(DB,'anthropic') : [],
    showCloudflareChoices ? providerConnections(DB,'cloudflare') : [],
    showMoonshotChoices ? DB.prepare(`SELECT id,label FROM connections WHERE provider_id='moonshot'
      ORDER BY label COLLATE NOCASE,id LIMIT ?`).bind(connectionLimit).all<{id:string;label:string}>().then(result => result.results) : [],
    showGitHubChoices ? githubComparisonConnections().then(({accounts}) => accounts) : [],
    showOpenRouterChoices ? openrouterConnections() : [],
    showVercelChoices ? vercelConnections() : [],
    forecasts && showAimlapiChoices ? aimlapiConnections() : []
  ]);
  const ociChoices = ociAccounts.map(({id,label}) => ({id,label}));
  const openaiForecastChoices = openaiAccounts.length > 1 || openaiForecastScope.invalid ||
    openaiState === 'ambiguous_scope' || openaiState === 'no_connection'
    ? openaiAccounts.map(({id,label}) => ({id,label})) : [];
  const anthropicForecastChoices = anthropicAccounts.map(({id,label}) => ({id,label}));
  const cloudflareForecastChoices = cloudflareAccounts.length > 1 || cloudflareForecastScope.invalid ||
    cloudflareState === 'no_connection' ? cloudflareAccounts.map(({id,label}) => ({id,label})) : [];
  const moonshotForecastChoices = moonshotAccounts.length > 1 || moonshotForecastScope.invalid ||
    moonshotState === 'no_connection' ? moonshotAccounts : [];
  const eligibleGitHubAccounts = githubForecastAccounts.filter(({personal,organization}) => Boolean(personal) !== Boolean(organization));
  const githubForecastChoices = eligibleGitHubAccounts.length > 1 || githubForecastScope.invalid ||
    githubState === 'ambiguous_scope' || githubState === 'no_connection'
    ? eligibleGitHubAccounts.map(({id,label}) => ({id,label})) : [];
  const openrouterForecastChoices = openrouterForecastAccounts.map(({id,label}) => ({id,label}));
  const vercelForecastChoices = vercelForecastAccounts.map(({id,label}) => ({id,label}));
  const aimlapiForecastChoices = aimlapiForecastAccounts.filter(({status}) => status !== 'paused').map(({id,label}) => ({id,label}));
  let aimlapiForecastHistoryHref: string | null = null;
  if (forecasts && !forecasts.truncated && !aimlapiForecastScope.invalid && aimlapiCoverage?.connection &&
    canImportHistory &&
    aimlapiCoverage.missingDates.some(date => historyRange(date,date,'aimlapi',now.getTime()))) {
    const { id } = aimlapiCoverage.connection;
    const account = aimlapiForecastAccounts.find(account => account.id === id) ?? await connection(DB,id);
    if (account && account.status !== 'paused' && (await loadConnectionCapabilities(DB,id))?.historicalUsage !== 'plan_required') {
      aimlapiForecastHistoryHref = '/connections/' + encodeURIComponent(id) + '#history-import-title';
    }
  }
  let openrouterForecastHistoryHref: string | null = null;
  if (forecasts && !forecasts.truncated && openrouterCoverage?.connection &&
    openrouterCoverage.missingDates.some(date => historyRange(date,date,'openrouter',now.getTime()))) {
    const { id } = openrouterCoverage.connection;
    const account = openrouterForecastAccounts.find(account => account.id === id) ?? await connection(DB,id);
    if (account && account.status !== 'paused' && (await loadConnectionCapabilities(DB,id))?.historicalUsage !== 'plan_required') {
      openrouterForecastHistoryHref = '/connections/' + encodeURIComponent(id) + '#history-import-title';
    }
  }
  let cloudflareForecastHistoryHref: string | null = null;
  if (forecasts && !forecasts.truncated && cloudflareCoverage?.connection && cloudflareCoverage.expectedThrough &&
    ((cloudflareState === 'unavailable' && !cloudflareCoverage.misalignedCurrencies.length) ||
      cloudflareCoverage.unavailableCurrencies.some(currency => !cloudflareCoverage.misalignedCurrencies.includes(currency)) ||
      forecasts.rows.some(row => row.providerId === 'cloudflare' &&
        (row.reason === 'incomplete_history' || row.reason === 'stale_history')))) {
    const latestExpected = new Date(Date.parse(cloudflareCoverage.expectedThrough) - 86_400_000).toISOString().slice(0,10);
    if (historyRange(forecasts.periodStart,latestExpected,'cloudflare',now.getTime())) {
      const { id } = cloudflareCoverage.connection;
      const account = cloudflareAccounts.find(account => account.id === id) ?? await connection(DB,id);
      if (account && account.status !== 'paused' && (await loadConnectionCapabilities(DB,id))?.historicalUsage !== 'plan_required') {
        cloudflareForecastHistoryHref = '/connections/' + encodeURIComponent(id) + '#history-import-title';
      }
    }
  }
  const rows = await addDisplayConversions(locals.env.DB, data.rows, locals.settings.displayCurrency);
  const incidents = showCurrent ? incidentList.items : incidentList.items.filter(item => item.id === linkedIncident.data?.toLowerCase());
  return { ...data, rows, filterState, projectCosts, forecasts, forecastConnection, invalidForecastConnection,
    forecastChoices: showForecastChoices ? ociChoices : [], openaiForecastScope, openaiForecastChoices,
    anthropicForecastScope, anthropicForecastChoices,
    cloudflareForecastScope, cloudflareForecastChoices, cloudflareForecastHistoryHref,
    moonshotForecastScope, moonshotForecastChoices, githubForecastScope, githubForecastChoices,
    openrouterForecastScope, openrouterForecastChoices, openrouterForecastHistoryHref,
    vercelForecastScope, vercelForecastChoices, aimlapiForecastScope, aimlapiForecastChoices, aimlapiForecastHistoryHref, anomalies, ociAnomalies,
    ociChoices: showAnomalyChoices ? ociChoices : [], ociConnection, incidents,
    incidentPage: showCurrent ? incidentPage : 1, incidentPreviousKey: showCurrent ? incidentList.previousKey : null,
    incidentNextKey: showCurrent ? incidentList.nextKey : null, balanceForecasts, cloudflarePanel, openrouterPanel, moonshotPanel, githubPanel,
    vercelPanel, aimlapiPanel };
};

export const actions: Actions = {
  acknowledgeAnomaly: async ({ locals, request }) => {
    const form = await readForm(request,locals.locale);
    const id = form.get('id');
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
      return fail(400,{error:'error.invalidForm' as const});
    }
    if (!await acknowledgeCostAnomaly(locals.env.DB,id,new Date().toISOString())) {
      return fail(404,{error:'error.notFound' as const});
    }
    return {success:'settings.saved' as const};
  }
};
