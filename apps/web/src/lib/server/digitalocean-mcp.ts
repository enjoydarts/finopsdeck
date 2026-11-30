import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ListToolsResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { findPlugin, ProviderError } from '../../../../../packages/providers/src/index.ts';
import { object, rateLimitError } from '../../../../../packages/plugin-sdk/src/index.ts';
import { mcpEndpoint, providerFetch } from './digitalocean-http.ts';

const toolName = 'balance-get';
const invalidResponse = () => new ProviderError('invalid_response');
export class McpAccessDenied extends ProviderError {
  readonly status: number;
  constructor(status: number) {
    super('unauthorized');
    this.status = status;
  }
}

function admits(value: unknown, type: string) {
  return (
    value === type ||
    (Array.isArray(value) && value.includes(type) && value.every((item) => item === type || item === 'null'))
  );
}

function reviewedTool(tool: Tool): boolean {
  const schema = tool.inputSchema;
  if (
    schema.type !== 'object' ||
    Object.keys(schema.properties ?? {}).length ||
    schema.required?.length ||
    Object.keys(schema).some(
      (key) =>
        !['type', 'properties', 'required', 'additionalProperties', '$schema', 'description', 'title'].includes(
          key
        )
    )
  )
    return false;
  if (tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint === true) return false;
  const output = tool.outputSchema;
  if (!output) return true; // Older DigitalOcean servers publish JSON text only.
  if (output.type !== 'object' || !output.required?.includes('balance')) return false;
  let balance = object(output.properties?.balance);
  if (balance.$ref === '#/$defs/Balance') balance = object(object(output.$defs).Balance);
  if (!admits(balance.type, 'object')) return false;
  const fields = object(balance.properties);
  return ['account_balance', 'month_to_date_balance', 'month_to_date_usage', 'generated_at'].every((key) =>
    admits(object(fields[key]).type, 'string')
  );
}

async function snapshot(token: string, now: string, fetcher: typeof fetch, receivedAt?: () => string) {
  const deadline = AbortSignal.timeout(12_000);
  let requests = 0;
  const transport = new StreamableHTTPClientTransport(new URL(mcpEndpoint), {
    requestInit: { redirect: 'manual', headers: { authorization: 'Bearer ' + token } },
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 0,
      maxReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1
    },
    fetch: async (input, init = {}) => {
      if (String(input) !== mcpEndpoint) throw new ProviderError('invalid_manifest');
      // A snapshot never subscribes to the optional server-initiated event stream.
      if (init.method === 'GET') return new Response(null, { status: 405 });
      if (++requests > 8) throw new ProviderError('upstream_error');
      const response = await providerFetch(mcpEndpoint, { ...init, signal: deadline }, fetcher);
      if (response.status === 429) throw rateLimitError(response, 'digitalocean');
      return response;
    }
  });
  const client = new Client(
    { name: 'FinOpsDeck', version: '0.1.0' },
    {
      capabilities: {},
      jsonSchemaValidator: {
        getValidator() {
          throw invalidResponse();
        }
      }
    }
  );
  const opts = { signal: deadline, timeout: 12_000 };
  try {
    await client.connect(transport, opts);
    if (!client.getServerCapabilities()?.tools) throw invalidResponse();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let found: Tool | undefined;
    do {
      // The generic request avoids compiling arbitrary output schemas from other advertised tools.
      const page = await client.request(
        { method: 'tools/list', params: cursor ? { cursor } : {} },
        ListToolsResultSchema,
        opts
      );
      for (const tool of page.tools) {
        if (tool.name !== toolName) continue;
        if (found || !reviewedTool(tool)) throw invalidResponse();
        found = tool;
      }
      cursor = page.nextCursor;
      if (cursor && (cursor.length > 1024 || cursors.has(cursor) || cursors.size >= 3)) throw invalidResponse();
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (!found) throw invalidResponse();
    const result = await client.request(
      { method: 'tools/call', params: { name: toolName, arguments: {} } },
      CallToolResultSchema,
      opts
    );
    if (result.isError) throw new ProviderError('upstream_error');
    if (found.outputSchema && !result.structuredContent) throw invalidResponse();
    const text = result.content?.[0];
    const raw = result.structuredContent
      ? result.structuredContent.balance
      : result.content?.length === 1 && text?.type === 'text'
        ? JSON.parse(text.text)
        : undefined;
    const balance = object(raw);
    const plugin = findPlugin('digitalocean')!;
    return (await plugin.collect({
      resourceId: 'account', now: receivedAt?.() ?? now, http: { get: async () => balance }
    }, 'snapshot')).observations;
  } finally {
    if (transport.sessionId && !deadline.aborted) await transport.terminateSession().catch(() => {});
    await client.close();
  }
}

export async function digitalOceanBalance(token: string, now: string, fetcher: typeof fetch = fetch, receivedAt?: () => string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await snapshot(token, now, fetcher, receivedAt);
    } catch (err) {
      if (err instanceof StreamableHTTPError) {
        if (err.code === 404 && attempt === 0) continue;
        if (err.code === 401 || err.code === 403) throw new McpAccessDenied(err.code);
      }
      if (err instanceof ProviderError) throw err;
      if (err instanceof SyntaxError) throw invalidResponse();
      throw new ProviderError('upstream_error');
    }
  }
}
