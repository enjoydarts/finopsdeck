import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { encryptCredentials } from '../../../packages/core/src/security.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const fixtureNow = '2026-03-02T12:00:00.000Z';
const connectionId = '0b000000-0000-4000-8000-000000000001';
const connectionLabel = 'Synthetic OpenRouter wallet';
const apiKey = 'synthetic-openrouter-management-key';
const archivedDay = '2026-02-20';
const usageByDay = {
  '2026-02-23': '0', '2026-02-24': '1', '2026-02-25': '2', '2026-02-26': '2',
  '2026-02-27': '2', '2026-02-28': '3', '2026-03-01': '4.000000000000000007'
};

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./' + basename(entrypoint))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const fixture = new AsyncLocalStorage();
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return fixture.getStore()?.at_ms ?? RealDate.now(); }
    };
    const clocked = (handler) => async (event, env, ctx) => {
      const state = await env.DB.prepare('SELECT at_ms, mode FROM fixture_state').first();
      return fixture.run({ ...state, db: env.DB }, () => worker[handler](event, env, ctx));
    };
    export default { ...worker, fetch: clocked('fetch'), queue: clocked('queue') };

    const usageByDay = ${JSON.stringify({ ...usageByDay, [archivedDay]: '1' })};
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== 'GET' || url.origin !== 'https://openrouter.ai' ||
          request.headers.get('authorization') !== ${JSON.stringify('Bearer ' + apiKey)}) {
        throw new Error('Unexpected upstream request in OpenRouter wallet fixture');
      }
      const { db, mode } = fixture.getStore();
      await db.prepare('INSERT INTO fixture_reads VALUES (?)').bind(url.pathname + url.search).run();
      if (url.pathname === '/api/v1/credits' && !url.search) {
        if (mode === 'unauthorized') return new Response('Unauthorized', { status: 401 });
        return new Response(mode === 'inconsistent'
          ? '{"data":{"total_credits":17.000000000000000007,"total_usage":3}}'
          : '{"data":{"total_credits":54.000000000000000007,"total_usage":40}}',
          { headers: { 'content-type': 'application/json' } });
      }
      const date = url.searchParams.get('date');
      const usage = usageByDay[date];
      if (url.pathname !== '/api/v1/activity' || url.search !== '?date=' + date || usage === undefined) {
        throw new Error('Unexpected OpenRouter Activity date or scope');
      }
      const row = { date, model: 'vendor/chat', model_permaslug: 'vendor/chat-202602',
        endpoint_id: 'synthetic-endpoint', provider_name: 'Synthetic inference provider',
        byok_usage_inference: 20, requests: 1, prompt_tokens: 2, completion_tokens: 3,
        reasoning_tokens: 4, cached_tokens: 5 };
      // Keep the upstream JSON number's exact decimal representation.
      return new Response('{"data":[' + JSON.stringify(row).slice(0, -1) + ',"usage":' + usage + '}]}',
        { headers: { 'content-type': 'application/json' } });
    };
  `;
}

test('OpenRouter collection powers the conditional wallet projection in Costs, Overview, REST and MCP', { timeout: 70_000 }, async () => {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-openrouter-wallet-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await cp(dirname(built), bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  await writeFile(fixture, workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const token = () => randomBytes(32).toString('base64url');
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({ root, workers: [{ configPath, secrets: {
    SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: encryptionKey
  } }] });
  try {
    const base = (await server.listen()).url.origin;
    const { DB } = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_state (at_ms INTEGER NOT NULL, mode TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_reads (path TEXT NOT NULL)')
    ]);
    await DB.prepare("INSERT INTO fixture_state VALUES (?, 'normal')").bind(Date.parse(fixtureNow)).run();
    const request = (path, options) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...options });
    const setup = await request('/setup', { method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' }) });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    const action = async (path, fields) => {
      const response = await request(path, { method: 'POST',
        headers: { origin: base, cookie, accept: 'application/json', 'x-sveltekit-action': 'true' },
        body: new URLSearchParams(fields) });
      if (response.status !== 200) assert.equal(response.status, 200, await response.text());
      const result = await response.json();
      assert.equal(result.type, 'success', JSON.stringify(result));
      return JSON.parse(result.data);
    };
    const values = await action('/settings?/createToken', { label: 'OpenRouter wallet integration', days: '1' });
    const bearer = { authorization: 'Bearer ' + values[values[0].token] };
    await DB.batch([
      DB.prepare(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
        VALUES (?, 'openrouter', ?, 'connected', ?, ?)`).bind(connectionId, connectionLabel, fixtureNow, Date.parse(fixtureNow) + 86_400_000),
      DB.prepare('INSERT INTO credentials (connection_id, encrypted) VALUES (?, ?)')
        .bind(connectionId, await encryptCredentials(encryptionKey, connectionId, { apiKey }))
    ]);

    const until = async (statement, finished) => {
      let result;
      for (let attempt = 0; attempt < 80; attempt++) {
        result = await statement.first();
        if (result && finished(result)) return result;
        await delay(100);
      }
      assert.fail('Collection did not finish: ' + JSON.stringify(result));
    };
    const connectionPage = '/connections/' + connectionId;
    const importDay = async date => {
      await action(connectionPage + '?/history', { from: date, to: date });
      return until(DB.prepare('SELECT status, last_error FROM connection_backfills WHERE connection_id = ?')
        .bind(connectionId), row => row.status !== 'pending');
    };
    const sampleDates = Object.keys(usageByDay);
    for (const date of sampleDates.slice(0, -1)) {
      assert.deepEqual(await importDay(date), { status: 'completed', last_error: null });
    }
    const advance = (milliseconds, mode) => DB.prepare('UPDATE fixture_state SET at_ms = at_ms + ?, mode = ?')
      .bind(milliseconds, mode).run();
    const collect = async mode => {
      // Manual collection has a five-minute cooldown.
      await advance(360_000, mode);
      await action('/connections?/collect', { connectionId });
      await until(DB.prepare('SELECT lease_token FROM connections WHERE id = ?').bind(connectionId), row => row.lease_token === null);
    };
    await collect('normal');

    const restPath = '/api/v1/balance-forecasts?' + new URLSearchParams({ connectionId });
    const rest = async () => {
      const response = await request(restPath, { headers: bearer });
      if (response.status !== 200) assert.equal(response.status, 200, await response.text());
      return (await response.json()).data;
    };
    const mcp = async (method, params) => {
      const response = await request('/mcp', { method: 'POST',
        headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const mcpWallet = async () => (await mcp('tools/call', {
      name: 'get_balance_forecasts', arguments: { connectionId }
    })).structuredContent.data;
    const browser = async path => {
      const response = await request(path, { headers: { cookie, accept: 'text/html' } });
      assert.equal(response.status, 200, path);
      return response.text();
    };

    assert.equal((await request(restPath)).status, 401);
    const report = await rest();
    assert.equal(report.truncated, false);
    assert.equal(report.rows.length, 1);
    assert.deepEqual(report.rows[0], {
      connectionId, connectionLabel, providerId: 'openrouter', resourceId: 'account',
      metricId: 'openrouter.remaining_credits', currency: 'USD', method: 'daily_credit_usage_no_funding',
      sourceRef: 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint',
      reason: 'projected', balance: { amount: '14.000000000000000007', currency: 'USD' }, observedAt: '2026-03-02T12:06:00.000Z',
      sampleStart: '2026-02-23', sampleEnd: '2026-03-02', sampleTimeZone: 'UTC', observedDays: 7,
      averageDailyDebit: { amount: '2.000000000000000001', currency: 'USD' }, exhaustionAt: '2026-03-09T12:06:00.000Z',
      scenarioRange: { earliestAt: '2026-03-06T00:06:00.000Z', latestAt: null }, backtest: null
    });
    assert.deepEqual(await mcpWallet(), report);
    const costs = (await browser('/costs')).match(/<section\b[^>]*aria-labelledby="balance-forecast-title"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(costs, /Synthetic OpenRouter wallet/);
    assert.match(costs, /Uses the average daily credit usage from the last seven complete UTC days/);
    const overview = await browser('/');
    assert.match(overview, new RegExp(`data-resource-state="projected" data-resource-connection="${connectionId}"`));
    assert.match(overview, /datetime="2026-03-09T12:06:00.000Z" data-resource-projection/);
    const walletRow = new RegExp(`<li\\b(?=[^>]*data-resource-connection="${connectionId}")[^>]*>[\\s\\S]*?<\\/li>`);
    const observedBalance = /USD\s+14\.000000000000000007/;
    assert.match(overview.match(walletRow)?.[0] ?? '', observedBalance);
    const scope = { connection: connectionId, section: 'balance', currency: 'USD' };
    const scopedOverview = filters => browser('/?' + new URLSearchParams({ ...scope, ...filters }));
    const selectedWallet = await scopedOverview();
    assert.ok(selectedWallet.includes('id="dashboard-resource-outlook"'), 'the selected USD wallet retains resource outlook');
    const selectedRow = selectedWallet.match(walletRow)?.[0] ?? '';
    assert.match(selectedRow, observedBalance);
    assert.match(selectedRow, /datetime="2026-03-09T12:06:00.000Z" data-resource-projection/);

    await DB.prepare("INSERT INTO projects (id, name) VALUES ('wallet-project', 'Synthetic wallet project')").run();
    for (const filters of [{ currency: 'EUR' }, { project: 'wallet-project' }, { from: archivedDay, to: archivedDay }]) {
      const row = (await scopedOverview(filters)).match(walletRow)?.[0] ?? '';
      assert.doesNotMatch(row, observedBalance);
      assert.doesNotMatch(row, /data-resource-projection/);
    }

    await advance(60_000, 'normal');
    assert.deepEqual(await importDay(archivedDay), { status: 'completed', last_error: null });
    assert.deepEqual(await rest(), report);

    await advance(60_000, 'unauthorized');
    assert.deepEqual(await importDay(archivedDay), { status: 'failed', last_error: 'unauthorized' });
    assert.deepEqual(await DB.prepare('SELECT status, last_collected_at FROM connections WHERE id = ?').bind(connectionId).first(),
      { status: 'connected', last_collected_at: report.rows[0].observedAt });
    const deniedHistory = await rest();
    assert.equal(deniedHistory.rows[0].reason, 'connection_unavailable');
    assert.equal(deniedHistory.rows[0].exhaustionAt, null);
    assert.deepEqual(await mcpWallet(), deniedHistory);
    await collect('normal');
    assert.equal((await rest()).rows[0].reason, 'projected');

    await collect('inconsistent');
    const inconsistent = await rest();
    assert.equal(inconsistent.rows[0].reason, 'inconsistent_credits');
    assert.equal(inconsistent.rows[0].exhaustionAt, null);
    assert.deepEqual(await mcpWallet(), inconsistent);
    assert.match(await browser('/costs'), /OpenRouter credit totals disagree with recorded usage/);
    const overviewRow = (await browser('/')).match(new RegExp(
      `<li data-resource-state="inconsistent_credits" data-resource-connection="${connectionId}"[^>]*>[\\s\\S]*?</li>`
    ))?.[0] ?? '';
    assert.match(overviewRow, /OpenRouter credit totals disagree with recorded usage/);
    assert.doesNotMatch(overviewRow, /data-resource-projection/);

    await collect('unauthorized');
    const denied = await rest();
    assert.equal(denied.rows[0].reason, 'connection_unavailable');
    assert.equal(denied.rows[0].exhaustionAt, null);
    assert.deepEqual(await mcpWallet(), denied);
    const { results } = await DB.prepare('SELECT path FROM fixture_reads ORDER BY rowid').all();
    const authorizedReads = dates => dates.flatMap(date => ['/api/v1/credits', '/api/v1/activity?date=' + date]);
    assert.deepEqual(results.map(row => row.path), [
      ...authorizedReads([...sampleDates, archivedDay]), '/api/v1/credits',
      ...authorizedReads(['2026-03-01', '2026-03-01']), '/api/v1/credits'
    ]);
    const { tools } = await mcp('tools/list', {});
    assert.match(tools.find(tool => tool.name === 'get_balance_forecasts')?.description ?? '', /MatMul Cloud, Moonshot, OpenRouter and AI\/ML API/);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
