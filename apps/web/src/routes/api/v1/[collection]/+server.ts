import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { providerCatalog } from '$lib/providers';
import { alerts, connections, queryMetrics } from '$lib/server/data';
import { encodeCsvCell, parseWindow, readPage } from '$lib/server/api-format';
import { loadCurrentCostAnomalies } from '$lib/server/cost-anomalies';
import { cloudflareCostAnomalyDate, loadCloudflareCostAnomalies } from '$lib/server/cloudflare-cost-anomalies';
import { costChangeConnectionProviders, costChangeProviders, loadCostChanges } from '$lib/server/cost-changes';
import { isDisplayCurrency } from '$lib/server/fx';
import { loadFixedCostForecast,loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';
import { loadAllowanceForecasts } from '$lib/server/allowance-forecasts';
import { loadBalanceForecasts } from '$lib/server/balance-forecasts';
import { loadOciCostAnomalies } from '$lib/server/oci-cost-anomalies';
import { openRouterCostAnomalyDate, loadOpenRouterCostAnomalies } from '$lib/server/openrouter-cost-anomalies';
import { queryProjectCosts } from '$lib/server/project-history';
import { costChangePeriods } from '../../../../../../../packages/pricing/src/cost-changes.ts';

export const GET: RequestHandler = async ({ locals, params, url }) => {
  const db = locals.env.DB;
  const query = url.searchParams;
  const page = readPage(query);
  const invalid = () => json({ error: { code: 'invalid_input', message: t(locals.locale, 'error.invalidForm') } }, { status: 400 });
  if (!page) return invalid();
  const connectionId = query.get('connectionId') ?? undefined;
  const from = query.get('from');
  const to = query.get('to');
  const window = from !== null && to !== null ? parseWindow(from, to) : null;
  if ((from !== null || to !== null) && !window) return invalid();
  const now = new Date();
  const asOf = now.toISOString();
  const projectId = query.get('projectId');
  if (params.collection === 'costs' && projectId !== null) {
    if (!window || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(projectId)) return invalid();
    const rows = await queryProjectCosts(db, projectId.toLowerCase(), window, { ...page, connectionId, limit: page.limit + 1 });
    return queryPage(rows, page, asOf);
  }

  switch (params.collection) {
    case 'providers': return paginate(providerCatalog, page, asOf);
    case 'connections': return queryPage(await connections(db,page.limit + 1,page.offset),page,asOf);
    case 'alerts': return queryPage(await alerts(db, page.limit + 1, page.offset), page, asOf);
    case 'cost-anomalies': {
      const [provider = 'oci', ...extraProviders] = query.getAll('provider');
      const [dateInput,...extraDates] = query.getAll('date');
      if (extraProviders.length || extraDates.length || query.getAll('connectionId').length > 1 ||
        [...query.keys()].some(key => !['provider','connectionId','date'].includes(key)) ||
        !z.uuid().optional().safeParse(connectionId).success) return invalid();
      if (provider === 'openrouter' || provider === 'cloudflare') {
        const [parseDate, load] = provider === 'openrouter'
          ? [openRouterCostAnomalyDate, loadOpenRouterCostAnomalies] as const
          : [cloudflareCostAnomalyDate, loadCloudflareCostAnomalies] as const;
        const date = parseDate(dateInput, now);
        if (!date) return invalid();
        return json({ data: await load(db, now, { connectionId: connectionId?.toLowerCase(), date }), meta: { asOf } });
      }
      if (dateInput !== undefined) return invalid();
      if (provider === 'oci') {
        return json({ data: await loadOciCostAnomalies(db, now, connectionId?.toLowerCase()), meta: { asOf } });
      }
      if (provider === 'anthropic' && connectionId === undefined) {
        return json({ data: { provider, ...await loadCurrentCostAnomalies(db, now) }, meta: { asOf } });
      }
      return invalid();
    }
    case 'cost-changes': {
      const [providerInput = 'oci', ...extraProviders] = query.getAll('provider');
      const [periodInput = 'day', ...extraPeriods] = query.getAll('period');
      const [displayCurrency, ...extraCurrencies] = query.getAll('displayCurrency');
      if (extraProviders.length || extraPeriods.length || extraCurrencies.length ||
        query.getAll('connectionId').length > 1 ||
        [...query.keys()].some(key => !['provider','period','displayCurrency','connectionId'].includes(key))) return invalid();
      const provider = costChangeProviders.find(option => option === providerInput);
      const period = costChangePeriods.find(option => option === periodInput);
      if (!provider || !period || displayCurrency !== undefined && !isDisplayCurrency(displayCurrency) ||
        connectionId !== undefined && (!costChangeConnectionProviders.has(provider) || !z.uuid().safeParse(connectionId).success)) return invalid();
      return json({ data: await loadCostChanges(db, { provider, period, now, displayCurrency,
        connectionId:connectionId?.toLowerCase() }), meta: { asOf } });
    }
    case 'forecast': {
      if (window || query.getAll('connectionId').length > 1 || !z.uuid().optional().safeParse(connectionId).success) return invalid();
      const { rows, ...summary } = await loadMonthlyForecastWithContracts(db, { connectionId,now });
      const end = page.offset + page.limit;
      return json({
        data: rows.slice(page.offset, end),
        meta: { ...summary, asOf, nextCursor: end < rows.length ? String(end) : null }
      });
    }
    case 'fixed-costs':
      if (query.size) return invalid();
      return json({ data: await loadFixedCostForecast(db,now), meta: {asOf} });
    case 'allowance-forecasts':
    case 'balance-forecasts': {
      if ([...query.keys()].some(key => key !== 'connectionId') || query.getAll('connectionId').length > 1 ||
          !z.uuid().optional().safeParse(connectionId).success) {
        return invalid();
      }
      const load = params.collection === 'allowance-forecasts' ? loadAllowanceForecasts : loadBalanceForecasts;
      return json({ data: await load(db,{connectionId:connectionId?.toLowerCase(),now}), meta: {asOf} });
    }
    case 'usage':
    case 'quotas':
    case 'costs':
    case 'balances':
    case 'exports': {
      const kinds = {
        usage: ['period_total', 'counter', 'gauge'],
        quotas: ['limit'],
        costs: ['cost'],
        balances: ['balance'],
        exports: undefined
      }[params.collection];
      const exported = params.collection === 'exports';
      const points = await queryMetrics(db, {
        connectionId, window: window ?? undefined, history: Boolean(window) || exported, kinds,
        ...(exported ? { includeSupersededEvidence: true } : {}),
        offset: exported ? 0 : page.offset, limit: exported ? 1001 : page.limit + 1
      });
      if (!exported) return queryPage(points, page, asOf);
      const truncated = points.length > 1000;
      if (truncated) points.pop();
      const format = query.get('format') ?? 'json';
      if (format !== 'csv' && format !== 'json') return invalid();
      if (format === 'json') return json({ data: points, meta: { asOf, limit: 1000, truncated } }, {
        headers: { 'content-disposition': 'attachment; filename="finopsdeck-observations.json"' }
      });
      const columns = [
        'connectionId', 'connectionLabel', 'providerId', 'resourceId', 'metricId', 'kind', 'value', 'unit', 'currency',
        'source', 'quality', 'coverage', 'completeness', 'observedAt', 'periodStart', 'periodEnd', 'providerUpdatedAt', 'resetAt'
      ] as const;
      const csv = [columns.join(','), ...points.map((point) => columns.map((key) => encodeCsvCell(point[key], key === 'value')).join(','))];
      return new Response(csv.join('\r\n') + '\r\n', {
        headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="finopsdeck-observations.csv"',
          'x-finopsdeck-truncated': String(truncated) }
      });
    }
    default: return json({ error: { code: 'not_found', message: t(locals.locale, 'error.notFound') } }, { status: 404 });
  }
};

function paginate<T>(rows: readonly T[], page: { offset: number; limit: number }, asOf: string) {
  const end = page.offset + page.limit;
  return json({ data: rows.slice(page.offset, end), meta: { asOf, nextCursor: end < rows.length ? String(end) : null } });
}

function queryPage<T>(rows: readonly T[], page: { offset: number; limit: number }, asOf: string) {
  return json({ data: rows.slice(0, page.limit), meta: {
    asOf, nextCursor: rows.length > page.limit ? String(page.offset + page.limit) : null
  } });
}
