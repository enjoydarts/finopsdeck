import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { providerCatalog } from '$lib/providers';
import { alerts, connection, connections, queryMetrics } from '$lib/server/data';
import { parseWindow } from '$lib/server/api-format';
import { awsCostExplorerUsageForecastScope, readAwsCostExplorerUsageForecast } from '$lib/server/aws-cost-explorer-usage-forecast';
import { awsCostExplorerUsageScope, readAwsCostExplorerUsage } from '$lib/server/aws-cost-explorer-usage-review';
import { readBoundedBody } from '$lib/server/request-body';
import { costAnomalyProviders, loadSelectedCostAnomalies } from '$lib/server/cost-anomaly-providers';
import { costChangeConnectionProviders, costChangeProviders, loadCostChanges } from '$lib/server/cost-changes';
import { isDisplayCurrency } from '$lib/server/fx';
import { loadFixedCostForecast,loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';
import { loadAllowanceForecasts } from '$lib/server/allowance-forecasts';
import { loadBalanceForecasts } from '$lib/server/balance-forecasts';
import { businessUnitCountScope,loadBusinessUnitCost } from '$lib/server/business-unit-costs';
import { loadNeonComputeCycle } from '$lib/server/neon-compute-cycle';
import { neonFreeComputeScope,readNeonFreeCompute } from '$lib/server/neon-free-compute';
import { readNeonFreeStorage } from '$lib/server/neon-free-storage';
import { loadNeonComputeEstimate, loadNeonStorageEstimate, loadNeonTransferEstimate, neonComputeQuoteScope } from '$lib/server/neon-compute-estimate';
import { loadNeonTransferForecast } from '$lib/server/neon-transfer-forecast';
import { openRouterUnitCostScope, readOpenRouterUnitCostReport } from '$lib/server/openrouter-unit-costs';
import { queryProjectCosts } from '$lib/server/project-history';
import { hasWorkspacePermission } from '$lib/server/workspace-permissions';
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
      'Read conditional wallet depletion forecasts for MatMul Cloud, Moonshot, OpenRouter and AI/ML API from saved balances and seven complete days of usage.']
  ] as const) {
    server.registerTool(name, { description, inputSchema: z.strictObject({connectionId:z.uuid().optional()}), annotations },
      async ({connectionId}) => {
        const now = new Date();
        return toolResult(await load(db,{connectionId:connectionId?.toLowerCase(),now}),now.toISOString());
      });
  }
  server.registerTool('get_cost_anomalies', {
    inputSchema: z.strictObject({
      provider: z.enum(costAnomalyProviders).default('oci'),
      connectionId: z.uuid().optional(),
      date: z.string().length(10).optional()
    }),
    annotations
  }, async (selection) => {
    const now = new Date();
    const data = await loadSelectedCostAnomalies(db, now, selection);
    return data ? toolResult(data, now.toISOString()) : invalidToolInput(locals.locale);
  });
  server.registerTool('get_aws_cost_explorer_anomalies',{
    description:t(locals.locale,'awsCostExplorer.anomalyScope'),
    inputSchema:awsCostExplorerUsageScope,annotations
  },async (selection) => {
    if (!hasWorkspacePermission(locals.member?.role,'admin')) {
      return { isError: true, content: [{ type: 'text', text: t(locals.locale,'error.forbidden') }] };
    }
    const asOf = new Date().toISOString();
    return toolResult(await readAwsCostExplorerUsage(db,selection),asOf);
  });
  server.registerTool('get_aws_cost_explorer_usage_forecast',{
    description:t(locals.locale,'awsCostExplorer.usageForecastScope'),
    inputSchema:awsCostExplorerUsageForecastScope,annotations
  },async (selection) => {
    if (!hasWorkspacePermission(locals.member?.role,'admin')) {
      return { isError: true, content: [{ type: 'text', text: t(locals.locale,'error.forbidden') }] };
    }
    const now = new Date();
    return toolResult(await readAwsCostExplorerUsageForecast(db,selection,now),now.toISOString());
  });
  server.registerTool('get_cost_changes', {
    inputSchema: z.strictObject({
      provider: z.enum(costChangeProviders).default('oci'),
      period: z.enum(costChangePeriods).default('day'),
      displayCurrency: z.string().length(3).regex(/^[A-Z]{3}$/).refine(isDisplayCurrency).optional(),
      connectionId: z.uuid().optional().describe(
        'Saved OCI, AI/ML API, Cloudflare, OpenAI, GitHub, OpenRouter, Moonshot, or Vercel connection. Select one when several are eligible.'
      ),
      openAiArchiveId: z.uuidv4().optional().describe(
        'Saved OpenAI cost archive for both windows, or the current window when paired with openAiPreviousArchiveId. Requires provider openai, an explicit connectionId, and a workspace admin or owner session.'
      ),
      openAiPreviousArchiveId: z.uuidv4().optional().describe(
        'Saved OpenAI cost archive for the previous window. Requires a distinct openAiArchiveId for the current window and the same connection and session scope.'
      )
    }),
    annotations
  }, async ({ provider, period, displayCurrency, connectionId, openAiArchiveId, openAiPreviousArchiveId }) => {
    const archiveId = openAiArchiveId?.toLowerCase();
    const previousArchiveId = openAiPreviousArchiveId?.toLowerCase();
    if (archiveId !== undefined || previousArchiveId !== undefined) {
      if (!hasWorkspacePermission(locals.member?.role, 'admin')) {
        return { isError: true, content: [{ type: 'text', text: t(locals.locale, 'error.forbidden') }] };
      }
      if (provider !== 'openai' || connectionId === undefined || archiveId === undefined ||
        archiveId === previousArchiveId) return invalidToolInput(locals.locale);
    }
    if (connectionId !== undefined && !costChangeConnectionProviders.has(provider)) return invalidToolInput(locals.locale);
    const now = new Date();
    return toolResult(await loadCostChanges(db, { provider, period, now, displayCurrency,
      connectionId:connectionId?.toLowerCase(), openAiArchiveId:archiveId, openAiPreviousArchiveId:previousArchiveId }), now.toISOString());
  });
  server.registerTool('get_neon_free_storage',{
    description:t(locals.locale,'neonStorage.tool'),
    inputSchema:neonFreeComputeScope,annotations
  },async ({connectionId,page}) => {
    const now = new Date();
    return toolResult(await readNeonFreeStorage(db,connectionId.toLowerCase(),now,page),now.toISOString());
  });
  server.registerTool('get_neon_free_compute',{
    description:t(locals.locale,'neonFree.tool'),
    inputSchema:neonFreeComputeScope,annotations
  },async ({connectionId,page}) => {
    const now = new Date();
    return toolResult(await readNeonFreeCompute(db,connectionId.toLowerCase(),now,page),now.toISOString());
  });
  server.registerTool('get_neon_compute_cycle',{
    description:t(locals.locale,'neonCycle.description'),
    inputSchema:neonComputeQuoteScope,annotations
  },async ({connectionId}) => {
    const now = new Date();
    const {forecast,backtest} = await loadNeonComputeCycle(db,connectionId.toLowerCase(),now);
    return toolResult({forecast,backtest},now.toISOString());
  });
  server.registerTool('get_neon_compute_estimate',{
    description:t(locals.locale,'neonCompute.savedDescription'),
    inputSchema:neonComputeQuoteScope,annotations
  },async ({connectionId}) => {
    const estimate = await loadNeonComputeEstimate(db,connectionId.toLowerCase());
    return toolResult(estimate?.quote ?? null);
  });
  server.registerTool('get_neon_storage_estimate',{
    description:t(locals.locale,'neonStorageEstimate.savedDescription'),
    inputSchema:neonComputeQuoteScope,annotations
  },async ({connectionId}) => {
    const estimate = await loadNeonStorageEstimate(db,connectionId.toLowerCase());
    return toolResult(estimate?.quote ?? null);
  });
  server.registerTool('get_neon_transfer_estimate',{
    description:t(locals.locale,'neonTransferEstimate.savedDescription'),
    inputSchema:neonComputeQuoteScope,annotations
  },async ({connectionId}) => {
    const estimate = await loadNeonTransferEstimate(db,connectionId.toLowerCase());
    return toolResult(estimate?.quote ?? null);
  });
  server.registerTool('get_neon_transfer_forecast',{
    description:t(locals.locale,'neonTransferForecast.savedDescription'),
    inputSchema:neonComputeQuoteScope,annotations
  },async ({connectionId}) => {
    const now = new Date();
    return toolResult(await loadNeonTransferForecast(db,connectionId.toLowerCase(),now),now.toISOString());
  });
  server.registerTool('get_openrouter_unit_costs',{inputSchema:openRouterUnitCostScope,annotations},async selection => {
    const now = new Date();
    const data = await readOpenRouterUnitCostReport(db,selection,now);
    return data ? toolResult(data,now.toISOString()) : invalidToolInput(locals.locale);
  });
  server.registerTool('get_business_unit_costs',{inputSchema:businessUnitCountScope,annotations},async ({countId})=>{
    const now=new Date();
    const data=await loadBusinessUnitCost(db,countId,now);
    return data ? toolResult(data,now.toISOString()) : invalidToolInput(locals.locale);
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
