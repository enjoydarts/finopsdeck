import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { providerCatalog } from '$lib/providers';
import { alerts, connection, connections, queryMetrics } from '$lib/server/data';
import { parseWindow } from '$lib/server/api-format';
import { readBoundedBody } from '$lib/server/request-body';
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
import { costChangePeriods } from '../../../../../packages/pricing/src/cost-changes.ts';

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const pageSize = z.number().int().min(1).max(100).default(50);
const filter = {
  connectionId: z.uuid().optional(),
  metricId: z.string().max(120).optional(),
  from: z.string().max(30).optional(),
  to: z.string().max(30).optional(),
  limit: pageSize
};

function toolResult(data: unknown, asOf = new Date().toISOString()) {
  const result = { data, asOf };
  return {
    structuredContent: result,
    content: [{ type: 'text' as const, text: JSON.stringify(result) }]
  };
}

export const POST: RequestHandler = async ({ locals, request, url }) => {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return new Response(null, { status: 415 });
  }
  const bytes = await readBoundedBody(request, 64 * 1024);
  if (!bytes) return new Response(null, { status: 413 });
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: t(locals.locale, 'error.invalidForm') } }, { status: 400 });
  }
  const db = locals.env.DB;
  const server = new McpServer({ name: 'FinOpsDeck', version: '0.1.0' });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });

  server.registerTool('list_providers', { inputSchema: { limit: pageSize }, annotations },
    ({ limit }) => toolResult(providerCatalog.slice(0, limit)));
  server.registerTool('list_connections', { inputSchema: { limit: pageSize }, annotations },
    async ({ limit }) => toolResult(await connections(db,limit)));
  server.registerTool('get_alerts', { inputSchema: { limit: pageSize }, annotations },
    async ({ limit }) => toolResult(await alerts(db, limit)));
  server.registerTool('get_connection_health', { inputSchema: { connectionId: z.uuid() }, annotations },
    async ({ connectionId }) => toolResult(await connection(db, connectionId)));
  server.registerTool('get_forecast', { inputSchema: { connectionId: z.uuid().optional() }, annotations },
    async ({ connectionId }) => {
      const now = new Date();
      return toolResult(await loadMonthlyForecastWithContracts(db, { connectionId, now }),now.toISOString());
    });
  server.registerTool('get_fixed_costs',{inputSchema:z.strictObject({}),annotations},async () => {
    const now = new Date();
    return toolResult(await loadFixedCostForecast(db,now), now.toISOString());
  });
  for (const [name, load, description] of [
    ['get_allowance_forecasts',loadAllowanceForecasts],
    ['get_balance_forecasts',loadBalanceForecasts,
      'Read conditional wallet depletion forecasts for MatMul Cloud, Moonshot and OpenRouter from saved balances and seven complete days of usage.']
  ] as const) {
    server.registerTool(name, { description, inputSchema: z.strictObject({connectionId:z.uuid().optional()}), annotations },
      async ({connectionId}) => {
        const now = new Date();
        return toolResult(await load(db,{connectionId:connectionId?.toLowerCase(),now}),now.toISOString());
      });
  }
  server.registerTool('get_cost_anomalies', {
    inputSchema: z.strictObject({
      provider: z.enum(['oci', 'anthropic', 'cloudflare', 'openrouter']).default('oci'),
      connectionId: z.uuid().optional(),
      date: z.string().length(10).optional()
    }),
    annotations
  }, async ({ provider, connectionId, date:dateInput }) => {
    const now = new Date();
    if (provider === 'openrouter' || provider === 'cloudflare') {
      const [parseDate, load] = provider === 'openrouter'
        ? [openRouterCostAnomalyDate, loadOpenRouterCostAnomalies] as const
        : [cloudflareCostAnomalyDate, loadCloudflareCostAnomalies] as const;
      const date = parseDate(dateInput, now);
      if (!date) return invalidToolInput(locals.locale);
      return toolResult(await load(db, now, { connectionId: connectionId?.toLowerCase(), date }), now.toISOString());
    }
    if (dateInput !== undefined || provider === 'anthropic' && connectionId !== undefined) return invalidToolInput(locals.locale);
    const data = provider === 'oci'
      ? await loadOciCostAnomalies(db, now, connectionId?.toLowerCase())
      : { provider, ...await loadCurrentCostAnomalies(db, now) };
    return toolResult(data, now.toISOString());
  });
  server.registerTool('get_cost_changes', {
    inputSchema: z.strictObject({
      provider: z.enum(costChangeProviders).default('oci'),
      period: z.enum(costChangePeriods).default('day'),
      displayCurrency: z.string().length(3).regex(/^[A-Z]{3}$/).refine(isDisplayCurrency).optional(),
      connectionId: z.uuid().optional()
    }),
    annotations
  }, async ({ provider, period, displayCurrency, connectionId }) => {
    if (connectionId !== undefined && !costChangeConnectionProviders.has(provider)) return invalidToolInput(locals.locale);
    const now = new Date();
    return toolResult(await loadCostChanges(db, { provider, period, now, displayCurrency,
      connectionId:connectionId?.toLowerCase() }), now.toISOString());
  });
  server.registerTool('get_project_costs', {
    inputSchema: {
      projectId: z.uuid(), from: z.string().max(30), to: z.string().max(30), limit: pageSize,
      cursor: z.number().int().min(0).max(50_000).default(0)
    },
    annotations
  }, async ({ projectId, from, to, limit, cursor }) => {
    const window = parseWindow(from, to);
    if (!window) return invalidToolInput(locals.locale);
    const rows = await queryProjectCosts(db, projectId.toLowerCase(), window, { offset: cursor, limit: limit + 1 });
    return toolResult({ costs: rows.slice(0, limit), nextCursor: rows.length > limit ? cursor + limit : null });
  });

  for (const [name, kinds] of [
    ['get_usage', ['period_total', 'counter', 'gauge']],
    ['get_quotas', ['limit']],
    ['get_costs', ['cost']],
    ['get_balances', ['balance']],
    ['get_cost_history', ['cost']]
  ] as const) {
    server.registerTool(name, { inputSchema: filter, annotations },
      async ({ connectionId, metricId, from, to, limit }) => {
        const window = from && to ? parseWindow(from, to) : null;
        if ((from !== undefined || to !== undefined) && !window) {
          return invalidToolInput(locals.locale);
        }
        const history = name === 'get_cost_history' || Boolean(window);
        const data = await queryMetrics(db, { connectionId, metricId, window: window ?? undefined, history, kinds, limit });
        return toolResult(data);
      });
  }

  await server.connect(transport);
  return transport.handleRequest(request, { parsedBody });
};

function invalidToolInput(locale: Parameters<typeof t>[0]) {
  return { isError: true, content: [{ type: 'text' as const, text: t(locale, 'error.invalidForm') }] };
}
