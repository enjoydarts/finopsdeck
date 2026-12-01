import {
  decimal, JsonNumber, object, parseLosslessJson, ProviderError, rateLimitError
} from '../../../../../packages/plugin-sdk/src/index.ts';
import { findPlugin } from '../../../../../packages/providers/src/index.ts';
import { scrapingBeeUsagePage } from '../../../../../packages/providers/scrapingbee/adapter.ts';
import { OAuthTokenThrottled, oauthToken } from './outbound-oauth-store.ts';
import { readBoundedBody } from './request-body.ts';

export const scrapingBeeIssuer = 'https://mcp.scrapingbee.com';
export const scrapingBeeResource = scrapingBeeIssuer + '/mcp';
const protocol = '2025-06-18';
const toolName = 'get_scrapingbee_usage';
const invalid = () => new ProviderError('invalid_response');
const sources = ['scrapingbee-credit-usage', 'scrapingbee-concurrency', 'scrapingbee-renewal'];

type Route = '/.well-known/oauth-protected-resource' | '/.well-known/oauth-authorization-server' |
  '/register' | '/token' | '/revoke' | '/mcp';

export async function scrapingBeeFetch(route: Route, init: RequestInit, fetcher: typeof fetch) {
  const timeout = AbortSignal.timeout(8_000);
  try {
    return await fetcher(scrapingBeeIssuer + route, {
      ...init, redirect: 'manual', credentials: 'omit', cache: 'no-store',
      signal: init.signal ? AbortSignal.any([timeout, init.signal]) : timeout
    });
  } catch {
    throw new ProviderError('upstream_error');
  }
}

function mediaType(response: Response) {
  return response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
}

function json(text: string) {
  try {
    return object(parseLosslessJson(text, { rejectDuplicateKeys: true }));
  } catch {
    throw invalid();
  }
}

async function responseText(response: Response, limit: number) {
  let bytes;
  try {
    bytes = await readBoundedBody(response, limit);
  } catch {
    throw new ProviderError('upstream_error');
  }
  if (!bytes) throw new ProviderError('response_too_large');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw invalid();
  }
}

export async function scrapingBeeOAuthJson(route: Exclude<Route, '/mcp' | '/revoke'>, init: RequestInit, fetcher: typeof fetch) {
  const response = await scrapingBeeFetch(route, init, fetcher);
  if (!(response.status === 200 || (route === '/register' && response.status === 201))) {
    await response.body?.cancel();
    if (response.status === 429) {
      const throttled = rateLimitError(response);
      if (route === '/token') throw new OAuthTokenThrottled(throttled.retryAt);
      throw throttled;
    }
    throw new ProviderError('upstream_error', undefined, response.status);
  }
  if (mediaType(response) !== 'application/json') {
    await response.body?.cancel();
    throw invalid();
  }
  return json(await responseText(response, 32 * 1024));
}

/** Decode the single response event on this stateless endpoint without losing integers. */
function eventData(text: string) {
  const frames = text.replaceAll(/\r\n?/g, '\n').split('\n\n');
  const events = frames.flatMap((frame, index) => {
    const fields = frame.split('\n');
    const data = fields.filter((line) => line === 'data' || line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''));
    if (!data.length) return [];
    if (index === frames.length - 1 || !fields.every((line) =>
      !line || line.startsWith(':') || /^(?:data|id|retry)(?::.*)?$/.test(line) || /^event: ?message$/.test(line)))
      throw invalid();
    return [data.join('\n')];
  });
  if (events.length !== 1) throw invalid();
  return events[0]!;
}

async function usageSnapshot(token: string, asOf: string, fetcher: typeof fetch, receivedAt?: () => string) {
  if (!oauthToken(token)) throw invalid();
  const deadline = AbortSignal.timeout(16_000);
  const headers = {
    authorization: 'Bearer ' + token,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': protocol
  };
  async function message(method: string, id?: number, params?: object) {
    const response = await scrapingBeeFetch('/mcp', {
      method: 'POST', headers, signal: deadline,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    }, fetcher);
    const status = response.status;
    if (status === 429 || status === 401 || status === 403) {
      await response.body?.cancel();
      if (status === 429) throw rateLimitError(response);
      throw new ProviderError('unauthorized', undefined, status);
    }
    if (status !== (id === undefined ? 202 : 200) || response.headers.has('mcp-session-id')) {
      await response.body?.cancel();
      throw new ProviderError('upstream_error', undefined, status);
    }
    if (id === undefined) {
      await response.body?.cancel();
      return {};
    }
    const media = mediaType(response);
    if (media !== 'application/json' && media !== 'text/event-stream') {
      await response.body?.cancel();
      throw invalid();
    }
    const text = await responseText(response, 256 * 1024);
    const payload = json(media === 'text/event-stream' ? eventData(text) : text);
    if (payload.jsonrpc !== '2.0' || !(payload.id instanceof JsonNumber) || decimal(payload.id, true) !== String(id))
      throw invalid();
    if (Object.hasOwn(payload, 'error')) {
      if (Object.hasOwn(payload, 'result')) throw invalid();
      throw new ProviderError('upstream_error');
    }
    return object(payload.result);
  }

  const init = await message('initialize', 1, {
    protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'FinOpsDeck', version: '0.1.0' }
  });
  if (init.protocolVersion !== protocol) throw invalid();
  object(object(init.capabilities).tools);
  await message('notifications/initialized');
  const list = await message('tools/list', 2, {});
  if (!Array.isArray(list.tools) || Object.hasOwn(list, 'nextCursor')) throw invalid();
  const matches = list.tools.map(object).filter((tool) => tool.name === toolName);
  if (matches.length !== 1) throw invalid();
  const tool = matches[0]!;
  const schema = object(tool.inputSchema);
  const annotations = object(tool.annotations);
  if (
    schema.type !== 'object' || schema.additionalProperties !== false ||
    Object.keys(object(schema.properties)).length ||
    Object.keys(schema).some((key) => !['type', 'properties', 'additionalProperties'].includes(key)) ||
    annotations.readOnlyHint !== true || annotations.destructiveHint !== false || annotations.openWorldHint !== false
  ) throw invalid();

  const result = await message('tools/call', 3, { name: toolName, arguments: {} });
  if (result.isError === true) throw new ProviderError('upstream_error');
  if (result.isError !== undefined && result.isError !== false) throw invalid();
  const content = result.content;
  if (!Array.isArray(content) || content.length > 1) throw invalid();
  const textContent = content.length ? object(content[0]) : undefined;
  if (textContent && (textContent.type !== 'text' || typeof textContent.text !== 'string')) throw invalid();
  const fallback = textContent ? json(textContent.text as string) : undefined;
  const manifest = findPlugin('scrapingbee')?.manifest;
  if (!manifest) throw new ProviderError('invalid_manifest');
  const observedAt = receivedAt?.() ?? asOf;
  const toPage = (value: unknown) => scrapingBeeUsagePage(value, manifest, asOf, () => observedAt);
  if (result.structuredContent === undefined) return toPage(fallback);
  const page = toPage(result.structuredContent);
  if (fallback && JSON.stringify(toPage(fallback)) !== JSON.stringify(page)) throw invalid();
  return page;
}

export async function scrapingBeeMcpUsage(token: string, asOf: string, fetcher: typeof fetch, receivedAt?: () => string) {
  try {
    return await usageSnapshot(token, asOf, fetcher, receivedAt);
  } catch (error) {
    if (error instanceof ProviderError && !error.sources) {
      throw new ProviderError(error.code, error.retryAt, error.httpStatus,
        sources.map((id) => ({ id, status: 'unavailable', error: error.code })));
    }
    throw error;
  }
}
