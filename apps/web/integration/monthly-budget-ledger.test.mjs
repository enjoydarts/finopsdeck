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
const token = () => randomBytes(32).toString('base64url');
const fixtureNow = '2026-12-03T12:00:00.000Z';
const firstDay = '2026-12-01';
const latestDay = '2026-12-02';
const apiKey = 'synthetic-budget-integration-key';
const connectionId = 'b0000000-0000-4000-8000-000000000001';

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
    const clocked = handler => async (event, env, ctx) => {
      const state = await env.DB.prepare('SELECT at_ms, first_amount, latest_amount FROM fixture_state').first();
      return fixture.run(state, () => worker[handler](event, env, ctx));
    };
    export default { ...worker, fetch: clocked('fetch'), queue: clocked('queue') };

    const firstDay = ${JSON.stringify(firstDay)};
    const latestDay = ${JSON.stringify(latestDay)};
    const daySeconds = 86_400;
    const timestamp = date => Date.parse(date) / 1000;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== 'GET' || request.headers.get('authorization') !== ${JSON.stringify('Bearer ' + apiKey)}) {
        throw new Error('Unexpected upstream request in monthly budget integration');
      }
      const { first_amount, latest_amount } = fixture.getStore();
      const amounts = { [firstDay]: first_amount, [latestDay]: latest_amount };
      if (url.origin === 'https://api.openai.com' && url.pathname.startsWith('/v1/organization/')) {
        if (url.pathname === '/v1/organization/spend_alerts') {
          return Response.json({ object: 'list', has_more: false, data: [] });
        }
        if (url.pathname === '/v1/organization/spend_limit') {
          return Response.json({ object: 'organization.spend_limit', interval: 'month', currency: 'USD',
            enforcement: { status: 'inactive' } });
        }
        const start = Number(url.searchParams.get('start_time'));
        const end = Number(url.searchParams.get('end_time'));
        if (url.searchParams.get('bucket_width') !== '1d' || end - start !== daySeconds * Number(url.searchParams.get('limit'))) {
          throw new Error('Unexpected OpenAI report window');
        }
        const costs = url.pathname === '/v1/organization/costs';
        if (!costs && !url.pathname.startsWith('/v1/organization/usage/')) throw new Error('Unexpected OpenAI report');
        const data = Object.entries(amounts).flatMap(([date, amount]) => {
          const from = timestamp(date);
          if (from < start || from >= end) return [];
          return [{ object: 'bucket', start_time: from, end_time: from + daySeconds,
            results: costs && amount !== null ? [{ object: 'organization.costs.result', amount: { currency: 'usd', value: amount } }] : [] }];
        });
        return Response.json({ object: 'page', has_more: false, next_page: null, data });
      }
      if (url.origin === 'https://openrouter.ai') {
        if (url.pathname === '/api/v1/credits' && !url.search) return Response.json({ data: { total_credits: 100, total_usage: 40 } });
        const date = url.searchParams.get('date');
        if (url.pathname === '/api/v1/activity' && url.search === '?date=' + date && Object.hasOwn(amounts, date)) {
          if (amounts[date] === null) return Response.json({ data: [] });
          const row = { date, model: 'vendor/chat', model_permaslug: 'vendor/chat-202612', endpoint_id: 'synthetic-endpoint',
            provider_name: 'Synthetic inference provider', byok_usage_inference: 20, requests: 1,
            prompt_tokens: 2, completion_tokens: 3, reasoning_tokens: 4, cached_tokens: 5 };
          return new Response('{"data":[' + JSON.stringify(row).slice(0, -1) + ',"usage":' + amounts[date] + '}]}',
            { headers: { 'content-type': 'application/json' } });
        }
      }
      throw new Error('Unexpected upstream request in monthly budget integration: ' + url.pathname);
    };
  `;
}

async function until(statement, finished) {
  let result;
  for (let attempt = 0; attempt < 100; attempt++) {
    result = await statement.first();
    if (result && finished(result)) return result;
    await delay(100);
  }
  assert.fail('Queue job did not finish: ' + JSON.stringify(result));
}

async function withBudgetFixture(provider, metricId, verify) {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-monthly-budget-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await cp(dirname(built), bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  await writeFile(fixture, workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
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
      DB.prepare('CREATE TABLE fixture_state (at_ms INTEGER NOT NULL, first_amount TEXT, latest_amount TEXT)'),
      DB.prepare("INSERT INTO fixture_state VALUES (?, '3.25', '4')").bind(Date.parse(fixtureNow)),
      DB.prepare(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
        VALUES (?, ?, 'Synthetic monthly budget', 'connected', ?, ?)`)
        .bind(connectionId, provider, fixtureNow, Date.parse(fixtureNow) + 86_400_000),
      DB.prepare('INSERT INTO credentials (connection_id, encrypted) VALUES (?, ?)')
        .bind(connectionId, await encryptCredentials(encryptionKey, connectionId, { apiKey }))
    ]);

    const request = (path, options) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...options });
    const setup = await request('/setup', { method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' }) });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    const action = async (path, fields) => {
      const response = await request(path, { method: 'POST',
        headers: { origin: base, cookie, accept: 'application/json', 'x-sveltekit-action': 'true' },
        body: new URLSearchParams(fields) });
      assert.equal(response.status, 200, path);
      const result = await response.json();
      assert.equal(result.type, 'success', JSON.stringify(result));
    };
    const setAmounts = async (first, latest) =>
      DB.prepare('UPDATE fixture_state SET at_ms = at_ms + 360000, first_amount = ?, latest_amount = ?').bind(first, latest).run();
    const collect = async (first, latest) => {
      await setAmounts(first, latest);
      const clock = await DB.prepare('SELECT at_ms FROM fixture_state').first('at_ms');
      await action('/connections?/collect', { connectionId });
      const result = await until(DB.prepare('SELECT status, last_error, last_collected_at, lease_token FROM connections WHERE id = ?')
        .bind(connectionId), row => row.lease_token === null);
      assert.deepEqual(result, { status: 'connected', last_error: null,
        last_collected_at: new Date(clock).toISOString(), lease_token: null });
    };
    const importFirstDay = async amount => {
      await setAmounts(amount, '4');
      await action('/connections/' + connectionId + '?/history', { from: firstDay, to: firstDay });
      const result = await until(DB.prepare('SELECT status, last_error FROM connection_backfills WHERE connection_id = ?')
        .bind(connectionId), row => row.status !== 'pending');
      assert.deepEqual(result, { status: 'completed', last_error: null });
    };
    const assertBudget = async (state, amount, difference) => {
      const response = await request('/', { headers: { cookie, accept: 'text/html' } });
      assert.equal(response.status, 200);
      const html = await response.text();
      const row = html.match(new RegExp(`<li\\b(?=[^>]*data-budget-connection="${connectionId}")[^>]*>[\\s\\S]*?</li>`))?.[0];
      assert.ok(row, 'Overview renders the saved budget');
      assert.ok(row.includes('data-budget-state="' + state + '"'), row);
      assert.match(row, /data-budget-currency="USD"/);
      assert.match(row, /data-budget-threshold="10"/);
      assert.equal(row.match(/data-budget-amount="([^"]+)"/)?.[1], amount);
      assert.equal(row.match(/data-budget-difference="([^"]+)"/)?.[1], difference);
    };
    const assertAlerts = async expected => {
      const { results } = await DB.prepare(`SELECT amount, currency, threshold, resolved_at FROM threshold_alerts
        WHERE connection_id = ? AND kind = 'budget_threshold' AND metric_id = ? ORDER BY created_at`).bind(connectionId, metricId).all();
      assert.deepEqual(results, expected.map(amount => ({ amount, currency: 'USD', threshold: '10', resolved_at: null })));
    };
    const assertAssessment = async expected => {
      const row = await DB.prepare('SELECT amount FROM budget_observations WHERE connection_id = ? AND metric_id = ? AND currency = ?')
        .bind(connectionId, metricId, 'USD').first();
      assert.equal(row?.amount, expected);
    };

    await importFirstDay('3.25');
    await collect('3.25', '4');
    await action('/alerts/rules?/saveBudget', {
      target: JSON.stringify([connectionId, 'account', metricId, 'USD']), revision: '', threshold: '10', notify: 'on'
    });
    await assertBudget('waiting');
    await collect('3.25', '4');
    await assertBudget('ready', '7.25', '2.75');
    await assertAssessment('7.25');
    await verify({ collect, importFirstDay, assertBudget, assertAlerts, assertAssessment });
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('OpenAI monthly budgets follow daily Costs corrections and assess historical days in the same snapshot', { timeout: 90_000 }, async () => {
  await withBudgetFixture('openai', 'openai.daily_cost', async ({ collect, importFirstDay, assertBudget, assertAlerts, assertAssessment }) => {
    await importFirstDay('6.250000000000000001');
    await assertBudget('ready', '10.250000000000000001', '-0.250000000000000001');
    await assertAlerts([]);

    await collect(null, '6');
    await assertBudget('waiting');
    await assertAssessment('7.25');
    await assertAlerts([]);

    await importFirstDay('0');
    await assertBudget('ready', '6', '4');
    await collect('5.000000000000000001', '6');
    await assertBudget('ready', '11.000000000000000001', '-1.000000000000000001');
    await assertAssessment('11.000000000000000001');
    await assertAlerts(['11.000000000000000001']);

    await importFirstDay(null);
    await assertBudget('waiting');
    await assertAlerts(['11.000000000000000001']);
  });
});

test('OpenRouter monthly budgets withhold withdrawn Activity and accept a restored zero', { timeout: 90_000 }, async () => {
  await withBudgetFixture('openrouter', 'openrouter.daily_inference_cost', async ({ collect, importFirstDay, assertBudget, assertAlerts, assertAssessment }) => {
    await importFirstDay('6.250000000000000001');
    await assertBudget('ready', '10.250000000000000001', '-0.250000000000000001');
    await assertAlerts([]);

    await importFirstDay(null);
    await assertBudget('waiting');
    await collect(null, '6');
    await assertBudget('waiting');
    await assertAssessment('7.25');
    await assertAlerts([]);

    await importFirstDay('0');
    await assertBudget('ready', '6', '4');
    await collect('0', '12.000000000000000001');
    await assertBudget('ready', '12.000000000000000001', '-2.000000000000000001');
    await assertAssessment('12.000000000000000001');
    await assertAlerts(['12.000000000000000001']);
  });
});
