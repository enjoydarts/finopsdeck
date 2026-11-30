import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digitalOceanBalance } from '../src/lib/server/digitalocean-mcp.ts';
import { collectDigitalOceanOAuth } from '../src/lib/server/digitalocean-oauth.ts';

const balance = {
  account_balance: '-2.51',
  month_to_date_balance: '6.49',
  month_to_date_usage: '9.00',
  generated_at: '2026-02-04T00:00:00Z'
};
function server(
  options: { changed?: boolean; malformed?: boolean; missing?: boolean; changedOutput?: boolean; payload?: object } = {}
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
        structuredContent: { balance: options.malformed ? { account_balance: 'bad' } : options.payload ?? balance }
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

test('MCP follows the REST decoder for sparse or delayed balance snapshots and preserves zeroes', async () => {
  const { fetcher } = server({ payload: { account_balance: '0', month_to_date_usage: '0' } });
  const points = await digitalOceanBalance('demo', '2026-02-04T00:00:01Z', fetcher);
  assert.deepEqual(points.map(point => [point.metricId, point.value, point.periodStart]), [
    ['digitalocean.account_balance', '0', undefined]
  ]);
  const report = server({ payload: { ...balance, month_to_date_usage: '0' } });
  const usage = (await digitalOceanBalance('demo', '2026-02-04T00:00:01Z', report.fetcher)).at(-1);
  assert.deepEqual([usage?.value, usage?.periodStart, usage?.periodEnd], ['0', '2026-02-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z']);
});

test('MCP assigns usage to the provider month after a queued job crosses midnight before receipt', async () => {
  const { fetcher } = server({ payload: { ...balance, generated_at: '2026-02-01T00:00:01Z' } });
  const receivedAt = '2026-02-01T00:00:02.000Z';
  const credential = { accessToken: 'demo', expiresAt: String(Date.now() + 3_600_000) };
  const readings = await collectDigitalOceanOAuth({} as Env, 'fixture', 'fixture', credential,
    '2026-01-31T23:59:59Z', fetcher, () => receivedAt);
  const usage = readings.find(point => point.metricId === 'digitalocean.month_to_date_usage');
  assert.deepEqual([usage?.observedAt, usage?.periodStart, usage?.periodEnd],
    [receivedAt, '2026-02-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z']);
});

test('MCP rate limits preserve Retry-After without starting a replacement session', async () => {
  const retry = new Date(Math.ceil(Date.now() / 1000) * 1000 + 60_000);
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls++;
    return new Response('private rate details', { status: 429, headers: { 'retry-after': retry.toUTCString() } });
  };
  await assert.rejects(digitalOceanBalance('demo', '2026-02-04T00:00:01Z', fetcher),
    { code: 'rate_limited', retryAt: +retry, message: 'rate_limited' });
  assert.equal(calls, 1);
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
