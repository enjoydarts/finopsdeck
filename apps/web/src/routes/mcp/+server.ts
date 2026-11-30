import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { providerCatalog } from '$lib/providers';
import { alerts, connection, connections, queryMetrics } from '$lib/server/data';
import { parseWindow } from '$lib/server/api-format';
import { readBoundedBody } from '$lib/server/request-body';
import { loadCurrentForecasts } from '$lib/server/forecasts';

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const pageSize = z.number().int().min(1).max(100).default(50);
const filter = {
  connectionId: z.uuid().optional(),
  metricId: z.string().max(120).optional(),
  from: z.string().max(30).optional(),
  to: z.string().max(30).optional(),
  limit: pageSize
};

function toolResult(data: unknown) {
  const result = { data, asOf: new Date().toISOString() };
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
    async ({ limit }) => toolResult((await connections(db)).slice(0, limit)));
  server.registerTool('get_alerts', { inputSchema: { limit: pageSize }, annotations },
    async ({ limit }) => toolResult(await alerts(db, limit)));
  server.registerTool('get_connection_health', { inputSchema: { connectionId: z.uuid() }, annotations },
    async ({ connectionId }) => toolResult(await connection(db, connectionId)));
  server.registerTool('get_forecast', { inputSchema: { connectionId: z.uuid().optional() }, annotations },
    async ({ connectionId }) => toolResult(await loadCurrentForecasts(db, { connectionId })));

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
          return { isError: true, content: [{ type: 'text' as const, text: t(locals.locale, 'error.invalidForm') }] };
        }
        const history = name === 'get_cost_history' || Boolean(window);
        const data = await queryMetrics(db, { connectionId, metricId, window: window ?? undefined, history, kinds, limit });
        return toolResult(data);
      });
  }

  await server.connect(transport);
  return transport.handleRequest(request, { parsedBody });
};
