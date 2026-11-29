export async function passkeyRequest<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(path, {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(response.status === 429 ? 'error.rateLimited' : 'passkeys.failed');
  return response.json();
}

export function passkeyError(error: unknown) {
  return error instanceof Error && error.message === 'error.rateLimited' ? 'error.rateLimited' : 'passkeys.failed';
}
