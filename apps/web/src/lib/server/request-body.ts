export async function readBoundedBody(request: Pick<Request, 'body' | 'headers'>, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get('content-length')) > limit) return null;
  if (!request.body) return new Uint8Array();
  const bytes = new Uint8Array(limit);
  const reader = request.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return bytes.slice(0, size);
      if (size + next.value.length > limit) {
        await reader.cancel();
        return null;
      }
      bytes.set(next.value, size);
      size += next.value.length;
    }
  } finally {
    reader.releaseLock();
  }
}
