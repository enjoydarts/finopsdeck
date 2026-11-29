import { json } from '@sveltejs/kit';
import { readBoundedBody } from './request-body.ts';

export async function passkeyBody(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return null;
  const bytes = await readBoundedBody(request, 32 * 1024);
  if (!bytes) return null;
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function passkeyFailure(status = 400) {
  return json({ error: status === 429 ? 'error.rateLimited' : 'passkeys.failed' }, { status });
}
