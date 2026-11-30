import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digitalOceanBalance } from '../src/lib/server/digitalocean-mcp.ts';

const balance = {
  account_balance: '-2.51',
  month_to_date_balance: '6.49',
  month_to_date_usage: '9.00',
  generated_at: '2026-02-04T00:00:00Z'
};
function server(
  options: { changed?: boolean; malformed?: boolean; missing?: boolean; changedOutput?: boolean } = {}
) {
  const calls: string[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://accounts.mcp.digitalocean.com/mcp');
    assert.equal(init?.redirect, 'manual');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer demo');
    const req = JSON.parse(String(init?.body));
    calls.push(req.method);
    if (req.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result;
    if (req.method === 'initialize')
      result = {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' }
      };
    else if (req.method === 'tools/list')
      result = req.params?.cursor
        ? {
            tools: options.missing
              ? []
              : [
                  {
                    name: 'balance-get',
                    outputSchema: {
                      type: 'object',
                      properties: { balance: { $ref: '#/$defs/Balance' } },
                      required: ['balance'],
                      $defs: {
                        Balance: {
                          type: ['object', 'null'],
                          properties: Object.fromEntries(
                            Object.keys(balance).map((key) => [
                              key,
                              {
                                type:
                                  options.changedOutput && key === 'account_balance'
                                    ? 'number'
                                    : ['string', 'null']
                              }
                            ])
                          )
                        }
                      }
                    },
                    inputSchema: {
                      type: 'object',
                      properties: options.changed ? { acct: { type: 'string' } } : {}
                    }
                  }
                ]
          }
        : { tools: [{ name: 'key-delete', inputSchema: { type: 'object' } }], nextCursor: 'second' };
    else {
      assert.deepEqual(req.params, { name: 'balance-get', arguments: {} });
      result = {
        content: [],
        structuredContent: { balance: options.malformed ? { account_balance: '5' } : balance }
      };
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  };
  return { fetcher, calls };
}
test('SDK negotiates, paginates without executing advertised writes, then calls only balance-get', async () => {
  const { calls, fetcher } = server();
  const points = await digitalOceanBalance('demo', '2026-02-04T00:00:01Z', fetcher);
  assert.deepEqual(
    points.map((p) => [p.metricId, p.value]),
    [
    ['digitalocean.account_balance', '-2.51'],
    ['digitalocean.month_to_date_balance', '6.49'],
      ['digitalocean.month_to_date_usage', '9']
    ]
  );
  assert.deepEqual(calls, ['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'tools/call']);
});
test('changed or missing balance tool is never called and invalid data is rejected', async () => {
  for (const options of [{ changed: true }, { changedOutput: true }, { missing: true }, { malformed: true }]) {
    const { calls, fetcher } = server(options);
    await assert.rejects(digitalOceanBalance('demo', '2026-02-04T00:00:01Z', fetcher));
    assert.equal(calls.includes('tools/call'), 'malformed' in options);
  }
});

test('401 and 403 remain distinguishable and provider error bodies are suppressed', async () => {
  for (const status of [401, 403]) {
    const reject: typeof fetch = async () => new Response('upstream-private-detail', { status });
    await assert.rejects(
      digitalOceanBalance('demo', '2026-02-04T00:00:01Z', reject),
      (error) =>
        error instanceof Error &&
        'status' in error &&
        error.status === status &&
        !error.message.includes('private-detail')
    );
  }
});

test('a missing session reinitializes once without following redirects', async () => {
  const s = server();
  let stale = false;
  const fetcher: typeof fetch = async (url, init) => {
    const rpc = JSON.parse(String(init?.body));
    if (!stale && rpc.method === 'tools/list') {
      stale = true;
      return new Response(null, { status: 404 });
    }
    return s.fetcher(url, init);
  };
  const points = await digitalOceanBalance('demo', '2026-02-04T00:00:01Z', fetcher);
  assert.equal(points.length, 3);
  assert.equal(s.calls.filter((method) => method === 'initialize').length, 2);
});

test('a hostile discovery document and a chunked oversize response cannot redirect bearer credentials', async () => {
  const { providerFetch, mcpEndpoint, issuerMetadata } = await import('../src/lib/server/digitalocean-http.ts');
  const forbiddenFetch: typeof fetch = async () => {
    assert.fail('unapproved request was emitted');
  };
  for (const url of ['https://other.test/mcp', mcpEndpoint + '?redirect=1', issuerMetadata]) {
    await assert.rejects(
      providerFetch(url, { headers: { authorization: 'Bearer demo' } }, forbiddenFetch),
      /invalid_manifest/
    );
  }
  const huge: typeof fetch = async () =>
    new Response(new Uint8Array(257 * 1024), { headers: { 'content-type': 'application/json' } });
  await assert.rejects((await providerFetch(mcpEndpoint, {}, huge)).arrayBuffer(), /response_too_large/);
});
