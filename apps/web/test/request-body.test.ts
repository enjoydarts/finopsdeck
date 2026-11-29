import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBoundedBody } from '../src/lib/server/request-body.ts';

test('request body limits apply to streamed bodies without a content length', async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4).fill(97));
      controller.enqueue(new Uint8Array(5).fill(98));
      controller.close();
    }
  });
  const request = new Request('https://example.test/', { method: 'POST', body: stream, duplex: 'half' });
  assert.equal(await readBoundedBody(request, 8), null);
});

test('reads an allowed body without changing its bytes', async () => {
  const request = new Request('https://example.test/', { method: 'POST', body: 'x=y' });
  const body = await readBoundedBody(request, 10);
  assert.equal(new TextDecoder().decode(body ?? undefined), 'x=y');
});
