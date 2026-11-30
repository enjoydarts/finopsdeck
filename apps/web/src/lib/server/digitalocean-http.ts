import { ProviderError, object } from '../../../../../packages/plugin-sdk/src/index.ts';

export const issuer = 'https://cloud.digitalocean.com';
export const resource = 'https://accounts.mcp.digitalocean.com';
export const mcpEndpoint = resource + '/mcp';
export const scope = 'billing:read';
export const resourceMetadata = resource + '/.well-known/oauth-protected-resource';
export const issuerMetadata = issuer + '/.well-known/oauth-authorization-server';
export const authorizeEndpoint = issuer + '/v1/oauth/authorize';
export const tokenEndpoint = issuer + '/v1/oauth/token';
export const registrationEndpoint = issuer + '/v1/oauth/register';
export const revokeEndpoint = issuer + '/v1/oauth/revoke';
const endpoints = new Set([
  resourceMetadata,
  issuerMetadata,
  registrationEndpoint,
  tokenEndpoint,
  revokeEndpoint,
  mcpEndpoint
]);

/** Only fixed reviewed URLs ever receive secrets. Bound chunked JSON and SSE before SDK parsing. */
export async function providerFetch(url: string, init: RequestInit, fetcher: typeof fetch): Promise<Response> {
  const hasBearer = new Headers(init.headers).has('authorization');
  if (!endpoints.has(url) || (hasBearer && url !== mcpEndpoint && url !== revokeEndpoint)) {
    throw new ProviderError('invalid_manifest');
  }
  const timeout = AbortSignal.timeout(8_000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const res = await fetcher(url, { ...init, signal, redirect: 'manual', credentials: 'omit', cache: 'no-store' });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new ProviderError('upstream_error');
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    return new Response(null, { status: res.status, headers: res.headers });
  }
  const limit = url === mcpEndpoint ? 256 * 1024 : 32 * 1024;
  if (Number(res.headers.get('content-length')) > limit) {
    await res.body.cancel();
    throw new ProviderError('response_too_large');
  }
  let size = 0;
  const reader = res.body.getReader();
  const bounded = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) {
        controller.close();
        return;
      }
      size += chunk.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new ProviderError('response_too_large');
      }
      controller.enqueue(chunk.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
  return new Response(bounded, { status: res.status, headers: res.headers });
}

export async function oauthJson(url: string, init: RequestInit, fetcher: typeof fetch) {
  const res = await providerFetch(url, init, fetcher);
  if (!res.ok) throw new ProviderError(res.status === 429 ? 'rate_limited' : 'upstream_error');
  if (res.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json')
    throw new ProviderError('invalid_response');
  return object(await res.json());
}
