import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { digestToken, encryptCredentials } from '../../../packages/core/src/security.ts';

const { parse } = createRequire(import.meta.resolve('@sveltejs/kit/package.json'))('devalue');
const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const connectionId = '11111111-4444-4444-8444-111111111111';
const organizationId = 'org-neon-compute-fixture';
const apiKey = 'neon-compute-fixture-token';
const replacementKey = 'neon-compute-replacement-fixture-token';
const organizationPath = '/api/v2/organizations/' + organizationId;
const consumptionPath = '/api/v2/consumption_history/v2/projects';
const cursor = 'next+/=page&value';
const now = '2026-12-06T08:00:00.000Z';
const from = '2026-12-03';
const to = '2026-12-04';
const start = '2026-12-03T00:00:00.000Z';
const middle = '2026-12-04T00:00:00.000Z';
const end = '2026-12-05T00:00:00.000Z';
const secret = () => randomBytes(32).toString('base64url');
const usd = amount => ({ amount, currency: 'USD' });
const emptyEstimate = /No saved compute estimate for this connection\./;
const savedTotal = /data-neon-compute-total="0\.159"/;
const checkButton = /<button\b([^>]*)>(?:(?!<\/button>).)*Check and save estimate/s;
const disabled = /(?:^|\s)disabled(?:[=\s]|$)/;

// Serialized into the Workerd fixture with the explicit values below.
function fixtureUpstream(context, settings) {
  const { organizationId, organizationPath, consumptionPath, apiKey, replacementKey, cursor, start, middle, end } = settings;
  const periods = [
    { period_id: '11111111-1111-4444-8444-111111111111', period_plan: 'launch', period_start: '2026-12-01T00:00:00Z' },
    { period_id: '22222222-2222-4444-8444-222222222222', period_plan: 'launch', period_start: '2026-12-01T00:00:00Z' }
  ];
  const day = (timeframe_start, timeframe_end, value) => ({
    timeframe_start, timeframe_end, metrics: value === null ? [] : [{ metric_name: 'compute_unit_seconds', value }]
  });
  const project = (projectId, index, first, second) => ({
    project_id: projectId,
    periods: [{ ...periods[index], consumption: [day(start, middle, first), day(middle, end, second)] }]
  });
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const { db, state } = context.getStore();
    await db.prepare('INSERT INTO fixture_neon_reads VALUES (?, ?, ?)').bind(state.mode, url.pathname, url.search).run();
    const requiredKey = state.mode === 'replacement' ? replacementKey : apiKey;
    if (request.method !== 'GET' || request.redirect !== 'manual' || url.origin !== 'https://console.neon.tech' ||
        request.headers.get('authorization') !== 'Bearer ' + requiredKey) {
      throw new Error('Unexpected Neon compute fixture request');
    }
    if (url.pathname === organizationPath && !url.search) {
      if (state.mode === 'limited') return new Response(null, { status: 429, headers: { 'Retry-After': '180' } });
      return Response.json({ id: organizationId, plan: 'launch', managed_by: 'console' });
    }
    if (url.pathname !== consumptionPath) throw new Error('Unexpected Neon compute fixture route');
    const page = url.searchParams.get('cursor');
    if (page === null) {
      return Response.json({ projects: [project('alpha-fixture', 0, 3600, 0)], pagination: { cursor } });
    }
    if (page === cursor) {
      return Response.json({ projects: [project('beta-fixture', 1, 0, state.mode === 'missing' ? null : 1800)] });
    }
    throw new Error('Unexpected Neon compute fixture cursor');
  };
}

function fixtureWorker(main) {
  const values = { organizationId, organizationPath, consumptionPath, apiKey, replacementKey, cursor, start, middle, end };
  return `
    import worker from ${JSON.stringify('./' + basename(main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.state.now_ms ?? RealDate.now(); }
    };
    globalThis.fetch = (${fixtureUpstream.toString()})(context, ${JSON.stringify(values)});
    export default { ...worker, async fetch(request, env, ctx) {
      const state = await env.DB.prepare('SELECT now_ms, mode FROM fixture_neon_compute').first();
      return context.run({ db: env.DB, state }, () => worker.fetch(request, env, ctx));
    } };
  `;
}

test('Neon compute checks persist complete quotes for passive readers of the same credential generation',
  { timeout: 60_000 }, async () => {
    const config = JSON.parse(await readFile(built, 'utf8'));
    const root = await mkdtemp(join(tmpdir(), 'finopsdeck-neon-compute-'));
    const bundle = join(root, 'worker');
    const configPath = join(root, 'wrangler.json');
    await cp(dirname(built), bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
    const fixture = join(bundle, 'neon-compute-fixture.mjs');
    await writeFile(fixture, fixtureWorker(config.main));
    config.main = fixture;
    config.assets.directory = resolve(dirname(built), config.assets.directory);
    await writeFile(configPath, JSON.stringify(config));
    const setupToken = secret();
    const encryptionKey = secret();
    const server = createTestHarness({
      root, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: encryptionKey } }]
    });

    try {
      const base = (await server.listen()).url.origin;
      const { DB } = await server.getWorker().getEnv();
      for (const name of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort()) {
        const sql = await readFile(new URL(name, migrations), 'utf8');
        await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
      }
      await DB.batch([
        DB.prepare('CREATE TABLE fixture_neon_compute (now_ms INTEGER NOT NULL, mode TEXT NOT NULL)'),
        DB.prepare('INSERT INTO fixture_neon_compute VALUES (?, ?)').bind(Date.parse(now), 'complete'),
        DB.prepare('CREATE TABLE fixture_neon_reads (mode TEXT NOT NULL, path TEXT NOT NULL, query TEXT NOT NULL)')
      ]);
      const request = (path, options) => server.fetch(base + path, { redirect: 'manual', ...options });
      const setup = await request('/setup', {
        method: 'POST', headers: { origin: base, accept: 'text/html' },
        body: new URLSearchParams({ setupToken, password: secret(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' })
      });
      assert.equal(setup.status, 303);
      const owner = setup.headers.getSetCookie().find(line => line.startsWith('finopsdeck_session=')).split(';', 1)[0];
      const post = (path, fields, cookie = owner, origin = base) => request(path, {
        method: 'POST', headers: { origin, cookie, accept: 'application/json', 'x-sveltekit-action': 'true' },
        body: new URLSearchParams(fields)
      });
      const tokenAction = await (await post('/settings?/createToken', { label: 'Neon compute read', days: '30' })).json();
      assert.equal(tokenAction.type, 'success');
      const bearer = { authorization: 'Bearer ' + parse(tokenAction.data).token };
      const adminToken = secret();
      const viewerToken = secret();
      const admin = 'finopsdeck_session=' + adminToken;
      const viewer = 'finopsdeck_session=' + viewerToken;
      const expiresAt = Date.parse('2026-12-09T00:00:00Z');
      const encrypted = await encryptCredentials(encryptionKey, connectionId, { organizationId, apiKey });
      await DB.batch([
        DB.prepare(`INSERT INTO workspace_members(id, role, status, locale, time_zone, display_currency, created_at)
          VALUES ('neon-fixture-admin', 'admin', 'active', 'en', 'UTC', 'USD', ?1),
                 ('neon-fixture-viewer', 'viewer', 'active', 'en', 'UTC', 'USD', ?1)`).bind(now),
        DB.prepare(`INSERT INTO workspace_member_sessions(token_hash, member_id, expires_at)
          VALUES (?1, 'neon-fixture-admin', ?3), (?2, 'neon-fixture-viewer', ?3)`)
          .bind(await digestToken(adminToken), await digestToken(viewerToken), expiresAt),
        DB.prepare(`INSERT INTO connections(id, provider_id, label, status, created_at, due_at)
          VALUES (?, 'neon', 'Neon compute fixture', 'connected', ?, ?)`).bind(connectionId, now, Date.parse(now)),
        DB.prepare('INSERT INTO credentials(connection_id, encrypted) VALUES (?, ?)').bind(connectionId, encrypted)
      ]);

      const pagePath = '/connections/' + connectionId + '/neon-compute';
      const check = (cookie = admin, origin) => post(pagePath, { from, to }, cookie, origin);
      const reads = async () => (await DB.prepare('SELECT mode, path, query FROM fixture_neon_reads ORDER BY rowid').all()).results;
      const setState = (at, mode) => DB.prepare('UPDATE fixture_neon_compute SET now_ms = ?, mode = ?')
        .bind(Date.parse(at), mode).run();
      const readPage = async (cookie = viewer) => {
        const response = await request(pagePath, { headers: { cookie, accept: 'text/html' } });
        assert.equal(response.status, 200);
        return response.text();
      };
      const restPath = '/api/v1/neon-compute-estimate?connectionId=' + connectionId;
      const rest = async () => {
        const response = await request(restPath, { headers: bearer });
        assert.equal(response.status, 200);
        return (await response.json()).data;
      };
      const mcp = async () => {
        const response = await request('/mcp', {
          method: 'POST', headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'get_neon_compute_estimate', arguments: { connectionId } } })
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.ok(result.result?.structuredContent, 'MCP returns the structured estimate');
        return result.result.structuredContent.data;
      };
      const assertPages = (rows, mode) => {
        assert.deepEqual(rows.map(row => [row.mode, row.path]), [
          [mode, organizationPath], [mode, consumptionPath], [mode, consumptionPath]
        ]);
        assert.equal(rows[0].query, '');
        for (const [index, row] of rows.slice(1).entries()) {
          const query = new URLSearchParams(row.query);
          assert.deepEqual(Object.fromEntries(query), {
            org_id: organizationId, granularity: 'daily', from: start, to: end, metrics: 'compute_unit_seconds', limit: '10',
            ...(index === 1 && { cursor })
          });
          assert.equal(query.size, index === 0 ? 6 : 7);
        }
      };

      assert.equal((await check(viewer)).status, 403);
      assert.equal((await check(admin, 'https://untrusted.example')).status, 403);
      const anonymous = await request(pagePath, {
        method: 'POST', headers: { origin: base, accept: 'text/html' }, body: new URLSearchParams({ from, to })
      });
      assert.equal(anonymous.status, 303);
      assert.equal(anonymous.headers.get('location'), '/login');
      assert.equal((await request(restPath)).status, 401);
      const adminButton = checkButton.exec(await readPage(admin));
      assert.ok(adminButton, 'admins can see the check button');
      assert.doesNotMatch(adminButton[1], disabled);
      const emptyPage = await readPage();
      const viewerButton = checkButton.exec(emptyPage);
      assert.ok(viewerButton, 'viewers can see the disabled check button');
      assert.match(viewerButton[1], disabled);
      assert.match(emptyPage, emptyEstimate);
      assert.equal(await rest(), null);
      assert.equal(await mcp(), null);
      assert.deepEqual(await reads(), []);

      const checked = await (await check()).json();
      assert.equal(checked.type, 'success');
      assertPages(await reads(), 'complete');
      const quote = await rest();
      assert.deepEqual(quote, {
        method: 'neon_compute_public_list_price', start: from, end: '2026-12-05',
        periodStart: '2026-12-01T00:00:00.000Z', periodEnd: null, plan: 'launch', observedAt: now,
        rate: { ...usd('0.106'), effectiveDate: '2025-11-03',
          sourceUrl: 'https://neon.com/blog/major-compute-price-reduction-on-neon' },
        total: { projectCount: 2, cuSeconds: '5400', estimatedCost: usd('0.159') },
        projects: [
          { id: 'alpha-fixture', cuSeconds: '3600', estimatedCost: usd('0.106') },
          { id: 'beta-fixture', cuSeconds: '1800', estimatedCost: usd('0.053') }
        ],
        daily: [
          { date: from, cuSeconds: '3600', estimatedCost: usd('0.106') },
          { date: to, cuSeconds: '1800', estimatedCost: usd('0.053') }
        ]
      });
      assert.deepEqual(await mcp(), quote);
      assert.match(await readPage(), savedTotal);
      assertPages(await reads(), 'complete');

      await setState('2026-12-06T08:10:00Z', 'missing');
      const incomplete = await (await check()).json();
      assert.equal(incomplete.type, 'failure');
      const afterIncomplete = await reads();
      assertPages(afterIncomplete.slice(3), 'missing');
      assert.deepEqual(await rest(), quote);
      assert.deepEqual(await mcp(), quote);
      assert.match(await readPage(), savedTotal);
      assert.deepEqual(await reads(), afterIncomplete);
      assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM cost_records WHERE connection_id = ?')
        .bind(connectionId).first('n'), 0);

      await setState('2026-12-06T08:20:00Z', 'limited');
      const throttled = await (await check()).json();
      const retryAt = Date.parse('2026-12-06T08:23:00Z');
      assert.equal(throttled.type, 'failure');
      assert.equal(throttled.status, 429);
      assert.deepEqual(parse(throttled.data), { error: 'rate_limited', from, to, retryAt });
      const afterThrottled = await reads();
      assert.deepEqual(afterThrottled.slice(afterIncomplete.length), [{ mode: 'limited', path: organizationPath, query: '' }]);

      const premature = await (await check()).json();
      assert.deepEqual(premature, throttled);
      assert.deepEqual(await rest(), quote);
      assert.deepEqual(await mcp(), quote);
      assert.match(await readPage(), savedTotal);
      assert.deepEqual(await reads(), afterThrottled);

      const replacement = await encryptCredentials(encryptionKey, connectionId, { organizationId, apiKey: replacementKey });
      await DB.batch([
        DB.prepare('UPDATE connections SET generation = generation + 1 WHERE id = ?').bind(connectionId),
        DB.prepare('UPDATE credentials SET encrypted = ? WHERE connection_id = ?').bind(replacement, connectionId)
      ]);
      assert.equal(await rest(), null);
      assert.equal(await mcp(), null);
      const rotatedPage = await readPage();
      assert.match(rotatedPage, emptyEstimate);
      assert.doesNotMatch(rotatedPage, savedTotal);
      assert.deepEqual(await reads(), afterThrottled);

      await setState('2026-12-06T08:25:00Z', 'replacement');
      assert.equal((await (await check()).json()).type, 'success');
      const replacementQuote = { ...quote, observedAt: '2026-12-06T08:25:00.000Z' };
      assert.deepEqual(await rest(), replacementQuote);
      assert.match(await readPage(), savedTotal);
      const afterReplacement = await reads();
      assertPages(afterReplacement.slice(afterThrottled.length), 'replacement');

      const pause = await post('/connections?/pause', { connectionId }, admin);
      assert.equal((await pause.json()).type, 'success');
      assert.equal(await rest(), null);
      assert.equal(await mcp(), null);
      const pausedPage = await readPage();
      assert.match(pausedPage, emptyEstimate);
      assert.doesNotMatch(pausedPage, savedTotal);
      assert.deepEqual(await reads(), afterReplacement);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
