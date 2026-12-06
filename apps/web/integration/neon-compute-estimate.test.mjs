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
const authPath = '/api/v2/auth';
const inventoryPath = '/api/v2/projects';
const cursor = 'next+/=page&value';
const now = '2026-12-06T08:00:00.000Z';
const from = '2026-12-03';
const to = '2026-12-04';
const start = '2026-12-03T00:00:00.000Z';
const middle = '2026-12-04T00:00:00.000Z';
const end = '2026-12-05T00:00:00.000Z';
const cycleStart = '2026-11-28T00:00:00.000Z';
const cycleEnd = '2026-12-08T00:00:00.000Z';
const secret = () => randomBytes(32).toString('base64url');
const usd = amount => ({ amount, currency: 'USD' });
const emptyEstimate = /No saved compute estimate for this connection\./;
const storageMeters = ['root_branch_bytes_month','child_branch_bytes_month','instant_restore_bytes_month',
  'snapshot_storage_bytes_month','object_storage_bytes_month'];
const transferMeters = ['public_network_transfer_bytes','private_network_transfer_bytes'];
const savedTotal = /data-neon-compute-total="0\.159"/;
const checkButton = /<button\b([^>]*)>(?:(?!<\/button>).)*Check and save estimate/s;
const disabled = /(?:^|\s)disabled(?:[=\s]|$)/;

// Serialized into the Workerd fixture with the explicit values below.
function fixtureUpstream(context, settings) {
  const { organizationId, organizationPath, consumptionPath, authPath, inventoryPath,
    apiKey, replacementKey, cursor, start, middle, end, storageMeters, transferMeters } = settings;
  const periods = [
    { period_id: '11111111-1111-4444-8444-111111111111', period_plan: 'launch', period_start: '2026-12-01T00:00:00Z' },
    { period_id: '22222222-2222-4444-8444-222222222222', period_plan: 'launch', period_start: '2026-12-01T00:00:00Z' }
  ];
  const day = (timeframe_start, timeframe_end, value, publicBytes = 3_000_000_000, privateBytes = null) => {
    const parts = [1_000_000_000, 2_000_000_000, 0, 250_000_000, 500_000_000];
    const metrics = storageMeters.flatMap((metric_name, index) => value === null && index === 4
      ? [] : [{ metric_name, value: parts[index] }]);
    if (value !== null) metrics.unshift({ metric_name: 'compute_unit_seconds', value });
    if (value !== null && publicBytes !== null) metrics.push({ metric_name: transferMeters[0], value: publicBytes });
    if (privateBytes !== null) metrics.push({ metric_name: transferMeters[1], value: privateBytes });
    return { timeframe_start, timeframe_end, metrics };
  };
  const project = (projectId, index, first, second, scale = false) => ({
    project_id: projectId,
    periods: [{ ...periods[index], ...(scale && {period_plan:'scale'}), consumption: [
      day(start, middle, first, undefined, scale ? 2_000_000_000 : null),
      day(middle, end, second, undefined, scale ? 0 : null)
    ] }]
  });
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const { db, state } = context.getStore();
    await db.prepare('INSERT INTO fixture_neon_reads VALUES (?, ?, ?)').bind(state.mode, url.pathname, url.search).run();
    const cycle = state.mode === 'cycle-open' || state.mode === 'cycle-closed' || state.mode === 'cycle-transfer-gap';
    const scale = state.mode === 'scale-midcycle';
    const requiredKey = state.mode === 'replacement' || state.mode === 'revoke-at-save' || cycle || scale ? replacementKey : apiKey;
    if (request.method !== 'GET' || request.redirect !== 'manual' || url.origin !== 'https://console.neon.tech' ||
        request.headers.get('authorization') !== 'Bearer ' + requiredKey) {
      throw new Error('Unexpected Neon compute fixture request');
    }
    if (url.pathname === organizationPath && !url.search) {
      if (state.mode === 'limited') return new Response(null, { status: 429, headers: { 'Retry-After': '180' } });
      return Response.json({ id: organizationId, plan: scale ? 'scale' : 'launch', managed_by: 'console' });
    }
    if (url.pathname === authPath && !url.search) {
      return Response.json({ auth_method: 'api_key_org', account_id: organizationId });
    }
    if (url.pathname === inventoryPath) {
      const actual = Object.fromEntries(url.searchParams);
      if (actual.org_id !== organizationId || actual.limit !== '2' || url.searchParams.size !== 2) {
        throw new Error('Unexpected Neon scope inventory query');
      }
      if (state.mode === 'scope-limited') return new Response(null, { status: 429, headers: { 'Retry-After': '180' } });
      const ids = state.mode === 'project-scope' ? ['alpha-fixture'] : ['alpha-fixture', 'beta-fixture'];
      return Response.json({ projects: ids.map(id => ({ id, name: id, org_id: organizationId,
        owner_id: organizationId, created_at: '2026-11-01T00:00:00Z' })) });
    }
    if (url.pathname !== consumptionPath) throw new Error('Unexpected Neon compute fixture route');
    const page = url.searchParams.get('cursor');
    if (cycle) {
      const closed = state.mode === 'cycle-closed';
      const { cycleStart, cycleEnd } = settings;
      const cutoff = closed ? cycleEnd : '2026-12-06T00:00:00.000Z';
      if (page !== null || url.searchParams.get('from') !== cycleStart || url.searchParams.get('to') !== cutoff) {
        throw new Error('Unexpected Neon native cycle window');
      }
      const edge = i => new Date(Date.parse(cycleStart) + i * 86_400_000).toISOString();
      return Response.json({ projects: ['alpha-fixture','beta-fixture'].map((id,index) => ({
        project_id: id,
        periods: [{ ...periods[index], period_start: cycleStart, ...(closed && { period_end: cycleEnd }),
          consumption: Array.from({ length: closed ? 10 : 8 }, (_,i) => {
            const normal = (index ? [450_000_000_000] : [400_000_000_000,150_000_000_000])[i] ??
              (closed && index === 1 && i === 8 ? 75_000_000_000 : 0);
            const publicBytes = state.mode === 'cycle-transfer-gap' && !index && i === 2 ? null :
              state.mode === 'cycle-transfer-gap' && !index && i === 3 ? 20_000_000_000 : normal;
            return day(edge(i),edge(i+1),index ? 0 : i < 8 ? 3600 : 10800,publicBytes);
          }) }]
      })) });
    }
    if (page === null) {
      if (state.mode === 'project-scope' || state.mode === 'missing-witness') {
        return Response.json({ projects: [project('alpha-fixture', 0, 3600, 0)] });
      }
      return Response.json({ projects: [project('alpha-fixture', 0, 3600, 0, scale)], pagination: { cursor } });
    }
    if (page === cursor) {
      return Response.json({ projects: [project('beta-fixture', 1, 0, state.mode === 'missing' ? null : 1800, scale)] });
    }
    throw new Error('Unexpected Neon compute fixture cursor');
  };
}

function fixtureWorker(main) {
  const values = { organizationId, organizationPath, consumptionPath, authPath, inventoryPath,
    apiKey, replacementKey, cursor, start, middle, end, cycleStart, cycleEnd, storageMeters, transferMeters };
  return `
    import worker from ${JSON.stringify('./' + basename(main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    import { withEnv } from 'cloudflare:workers';
    const context = new AsyncLocalStorage();
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.state.now_ms ?? RealDate.now(); }
    };
    globalThis.fetch = (${fixtureUpstream.toString()})(context, ${JSON.stringify(values)});
    export default { ...worker, async fetch(request, env, ctx) {
      const state = await env.DB.prepare('SELECT now_ms, mode FROM fixture_neon_compute').first();
      const db = env.DB;
      const guarded = state.mode === 'revoke-at-save' ? new Proxy(db,{get(target,key) {
        if (key === 'batch') return async statements => {
          await db.prepare("DELETE FROM workspace_member_sessions WHERE member_id='neon-fixture-admin'").run();
          return db.batch(statements);
        };
        const value = Reflect.get(target,key,target);
        return typeof value === 'function' ? value.bind(target) : value;
      }}) : db;
      return context.run({ db, state }, () => {
        if (guarded === db) return worker.fetch(request, env, ctx);
        const bindings = { ...env, DB: guarded };
        return withEnv(bindings, () => worker.fetch(request, bindings, ctx));
      });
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
      const callMcp = async name => {
        const response = await request('/mcp', {
          method: 'POST', headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name, arguments: { connectionId } } })
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.ok(result.result?.structuredContent, 'MCP returns the structured estimate');
        return result.result.structuredContent;
      };
      const mcp = async () => (await callMcp('get_neon_compute_estimate')).data;
      const storagePath = '/api/v1/neon-storage-estimate?connectionId=' + connectionId;
      const storageRead = async () => {
        const response = await request(storagePath, { headers: bearer });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        const envelope = await response.json();
        const tool = await callMcp('get_neon_storage_estimate');
        assert.deepEqual(tool.data, envelope.data);
        const userResponse = await request(storagePath, { headers: { cookie: viewer } });
        assert.equal(userResponse.status, 200);
        assert.deepEqual((await userResponse.json()).data, envelope.data);
        return envelope.data;
      };
      const transferPath = '/api/v1/neon-transfer-estimate?connectionId=' + connectionId;
      const transferRead = async () => {
        const response = await request(transferPath, { headers: bearer });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        const envelope = await response.json();
        assert.deepEqual((await callMcp('get_neon_transfer_estimate')).data, envelope.data);
        const userResponse = await request(transferPath, { headers: { cookie: viewer } });
        assert.equal(userResponse.status, 200);
        assert.deepEqual((await userResponse.json()).data, envelope.data);
        return envelope.data;
      };
      const predictionPath = '/api/v1/neon-transfer-forecast?connectionId=' + connectionId;
      const predictionRead = async now => {
        const response = await request(predictionPath, { headers: bearer });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        const envelope = await response.json();
        assert.equal(envelope.meta.asOf, now);
        const tool = await callMcp('get_neon_transfer_forecast');
        assert.equal(tool.asOf, now);
        assert.deepEqual(tool.data, envelope.data);
        const viewed = await request(predictionPath, { headers: { cookie: viewer } });
        assert.equal(viewed.status, 200);
        assert.deepEqual((await viewed.json()).data, envelope.data);
        return envelope.data;
      };
      const cyclePath = '/api/v1/neon-compute-cycle?connectionId=' + connectionId;
      const cycleRead = async at => {
        const response = await request(cyclePath, { headers: bearer });
        assert.equal(response.status, 200);
        const envelope = await response.json();
        const tool = await callMcp('get_neon_compute_cycle');
        assert.equal(envelope.meta.asOf, at);
        assert.equal(tool.asOf, at);
        assert.deepEqual(tool.data, envelope.data);
        return envelope.data;
      };
      const assertPages = (rows, mode) => {
        assert.deepEqual(rows.map(row => [row.mode, row.path]), [
          [mode, organizationPath], [mode, authPath], [mode, inventoryPath], [mode, consumptionPath], [mode, consumptionPath]
        ]);
        assert.equal(rows[0].query, '');
        assert.equal(rows[1].query, '');
        assert.deepEqual(Object.fromEntries(new URLSearchParams(rows[2].query)), { org_id: organizationId, limit: '2' });
        for (const [index, row] of rows.slice(3).entries()) {
          const query = new URLSearchParams(row.query);
          assert.deepEqual(Object.fromEntries(query), {
            org_id: organizationId, granularity: 'daily', from: start, to: end,
            metrics: ['compute_unit_seconds', ...storageMeters, ...transferMeters].join(','), limit: '10',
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
      assert.equal((await request(storagePath)).status, 401);
      assert.equal((await request(storagePath + '&connectionId=' + connectionId, { headers: bearer })).status, 400);
      assert.equal(await storageRead(), null);
      assert.equal((await request(transferPath)).status, 401);
      assert.equal((await request(transferPath + '&other=1', { headers: bearer })).status, 400);
      assert.equal(await transferRead(), null);
      assert.equal((await request(predictionPath)).status, 401);
      assert.equal((await request(predictionPath + '&other=1', { headers: bearer })).status, 400);
      assert.deepEqual(await predictionRead(now), {forecast:null,backtest:null});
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

      await setState(now, 'project-scope');
      const scoped = await check();
      assert.equal(scoped.status, 422, 'a project-scoped key cannot create an organization quote');
      assert.deepEqual(parse((await scoped.json()).data), { error: 'scope_required', from, to, retryAt: null });
      assert.equal(await rest(), null);
      assert.equal(await mcp(), null);
      assert.match(await readPage(), emptyEstimate);
      assert.deepEqual((await reads()).map(row => row.path), [organizationPath, authPath, inventoryPath]);

      const legacyIssuedAt = '2026-12-06T06:00:00.000Z';
      const legacyQuote = {
        method: 'neon_compute_public_list_price', start: from, end: '2026-12-05',
        periodStart: cycleStart, periodEnd: null, plan: 'launch', observedAt: legacyIssuedAt,
        rate: { ...usd('0.106'), effectiveDate: '2025-11-03',
          sourceUrl: 'https://neon.com/blog/major-compute-price-reduction-on-neon' },
        total: { projectCount: 1, cuSeconds: '3600', estimatedCost: usd('0.106') },
        projects: [{ id: 'alpha-fixture', cuSeconds: '3600', estimatedCost: usd('0.106') }],
        daily: [{ date: from, cuSeconds: '3600', estimatedCost: usd('0.106') }]
      };
      const legacyForecast = { issuedAt: legacyIssuedAt, periodStart: cycleStart, periodEnd: cycleEnd, forecast: usd('0.95') };
      await DB.batch([
        DB.prepare(`INSERT INTO neon_compute_quotes(connection_id,generation,requested_at,quote,cycle_eligible)
          SELECT id,generation,?,?,1 FROM connections WHERE id=?`).bind(legacyIssuedAt, JSON.stringify(legacyQuote), connectionId),
        DB.prepare(`INSERT INTO neon_compute_cycle_issues(connection_id,generation,period_end,issued_at,forecast)
          SELECT id,generation,?,?,? FROM connections WHERE id=?`).bind(cycleEnd, legacyIssuedAt, JSON.stringify(legacyForecast), connectionId)
      ]);
      assert.equal(await rest(), null);
      assert.equal(await mcp(), null);
      assert.deepEqual(await cycleRead(now), { forecast: null, backtest: null });
      assert.match(await readPage(), emptyEstimate);
      await DB.prepare('DELETE FROM fixture_neon_reads').run();
      const checkedAt = '2026-12-06T08:02:00.000Z';
      await setState(checkedAt, 'complete');

      const checked = await (await check(owner)).json();
      assert.equal(checked.type, 'success');
      assertPages(await reads(), 'complete');
      const quote = await rest();
      assert.deepEqual(quote, {
        method: 'neon_compute_public_list_price', start: from, end: '2026-12-05',
        periodStart: '2026-12-01T00:00:00.000Z', periodEnd: null, plan: 'launch', observedAt: checkedAt,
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
      const storage = await storageRead();
      assert.equal(storage.observedAt, checkedAt);
      assert.equal(storage.start, from);
      assert.equal(storage.end, '2026-12-05');
      assert.equal(storage.rateCheckedOn, '2026-12-06');
      assert.deepEqual(storage.total, usd('4.336'));
      assert.deepEqual(storage.components.map(row=>[row.meter,row.observedByteMonths,row.estimatedCost.amount,row.reported,row.expected]), [
        [storageMeters[0],'4000000000','1.4',4,4], [storageMeters[1],'8000000000','2.8',4,4],
        [storageMeters[2],'0','0',4,4], [storageMeters[3],'1000000000','0.09',4,4],
        [storageMeters[4],'2000000000','0.046',4,4]
      ]);
      assert.deepEqual(storage.projects.map(project=>project.id), ['alpha-fixture','beta-fixture']);
      assert.deepEqual(storage.daily.map(row=>row.date), [from,to]);
      const midcycleTransfer = await transferRead();
      assert.equal(midcycleTransfer.start, from);
      assert.equal(midcycleTransfer.total, null);
      assert.deepEqual(midcycleTransfer.publicTransfer, { state:'opening_required',observedBytes:'12000000000',reported:4,expected:4,
        billableBytes:null,estimatedCost:null });
      assert.equal(midcycleTransfer.privateTransfer.state, 'not_applicable');
      const combinedPage = await readPage();
      assert.match(combinedPage, /data-neon-storage-total="4\.336"/);
      assert.match(combinedPage, /data-neon-storage-project="alpha-fixture"/);
      assert.match(combinedPage, /data-neon-transfer-quote/);
      assert.match(combinedPage, /data-transfer-state="opening_required"/);
      assertPages(await reads(), 'complete');

      await setState('2026-12-06T08:10:00Z', 'missing');
      const incomplete = await (await check()).json();
      assert.equal(incomplete.type, 'success', 'storage can refresh when compute is missing');
      const afterIncomplete = await reads();
      assertPages(afterIncomplete.slice(5), 'missing');
      assert.deepEqual(await rest(), quote);
      assert.deepEqual(await mcp(), quote);
      const partialStorage = await storageRead();
      assert.equal(partialStorage.observedAt, '2026-12-06T08:10:00.000Z');
      assert.equal(partialStorage.total, null);
      assert.deepEqual(partialStorage.components[4], { meter:storageMeters[4],rate:'0.023',reported:3,expected:4,
        observedByteMonths:'1500000000',estimatedCost:null });
      assert.deepEqual(partialStorage.daily[1].components[4].estimatedCost, null);
      const partialTransfer = await transferRead();
      assert.deepEqual(partialTransfer.publicTransfer, { state:'opening_required',observedBytes:'9000000000',reported:3,expected:4,
        billableBytes:null,estimatedCost:null });
      const partialPage = await readPage();
      assert.match(partialPage, savedTotal);
      assert.doesNotMatch(partialPage, /data-neon-storage-total=/);
      assert.match(partialPage, /data-neon-storage-daily/);
      assert.deepEqual(await reads(), afterIncomplete);
      assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM cost_records WHERE connection_id = ?')
        .bind(connectionId).first('n'), 0);

      await setState('2026-12-06T08:12:00Z', 'missing-witness');
      const incompleteWitness = await (await check()).json();
      assert.equal(incompleteWitness.status, 422);
      assert.deepEqual(parse(incompleteWitness.data), { error: 'incomplete', from, to, retryAt: null });
      assert.deepEqual(await rest(), quote);
      assert.deepEqual(await mcp(), quote);
      assert.deepEqual(await storageRead(), partialStorage);
      assert.deepEqual(await transferRead(), partialTransfer);
      const afterMissingWitness = await reads();
      assert.deepEqual(afterMissingWitness.slice(afterIncomplete.length).map(row => row.path),
        [organizationPath, authPath, inventoryPath, consumptionPath]);

      await setState('2026-12-06T08:15:00Z', 'scope-limited');
      const authThrottled = await (await check()).json();
      assert.equal(authThrottled.status, 429);
      assert.deepEqual(parse(authThrottled.data), {
        error: 'rate_limited', from, to, retryAt: Date.parse('2026-12-06T08:18:00Z')
      });
      const afterAuthThrottled = await reads();
      assert.deepEqual(afterAuthThrottled.slice(afterMissingWitness.length).map(row => row.path), [organizationPath, authPath, inventoryPath]);
      assert.deepEqual(await (await check()).json(), authThrottled);
      assert.deepEqual(await rest(), quote);
      assert.deepEqual(await reads(), afterAuthThrottled);

      await setState('2026-12-06T08:20:00Z', 'limited');
      const throttled = await (await check()).json();
      const retryAt = Date.parse('2026-12-06T08:23:00Z');
      assert.equal(throttled.type, 'failure');
      assert.equal(throttled.status, 429);
      assert.deepEqual(parse(throttled.data), { error: 'rate_limited', from, to, retryAt });
      const afterThrottled = await reads();
      assert.deepEqual(afterThrottled.slice(afterAuthThrottled.length), [{ mode: 'limited', path: organizationPath, query: '' }]);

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
      assert.equal(await storageRead(), null);
      assert.equal(await transferRead(), null);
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
      assert.equal(await storageRead(), null);
      assert.equal(await transferRead(), null);
      const pausedPage = await readPage();
      assert.match(pausedPage, emptyEstimate);
      assert.doesNotMatch(pausedPage, savedTotal);
      assert.deepEqual(await reads(), afterReplacement);

      // Stage the fresh collection below without scheduling a background job in the harness.
      await DB.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").bind(connectionId).run();
      const cycleReview = lastDate => post(pagePath, { from: cycleStart.slice(0,10), to: lastDate }, admin);
      const capture = cookie => post(pagePath, { operation: 'record_cycle_forecast' }, cookie);
      const issues = async () => (await DB.prepare(
        'SELECT issued_at, forecast, outcome FROM neon_organization_compute_cycle_issues WHERE connection_id = ? ORDER BY period_end'
      ).bind(connectionId).all()).results;

      await setState('2026-12-06T09:00:00Z', 'cycle-open');
      assert.equal((await (await cycleReview('2026-12-05')).json()).type, 'success');
      let openReads = await reads();
      assert.deepEqual(openReads.slice(afterReplacement.length).map(row => row.path), [organizationPath, authPath, inventoryPath, consumptionPath]);
      const anchored = await transferRead();
      assert.equal(anchored.publicAllowanceBytes, '500000000000');
      assert.deepEqual(anchored.total, usd('4.5'));
      assert.deepEqual(anchored.publicTransfer, { state:'ready',observedBytes:'1000000000000',reported:16,expected:16,
        billableBytes:'50000000000',estimatedCost:usd('4.5') });
      assert.deepEqual(anchored.daily.slice(0,3).map(row=>row.publicTransfer.estimatedCost), [usd('0'),usd('4.5'),usd('0')]);
      assert.deepEqual(anchored.projects.map(row=>[row.id,row.remainingPublicAllowanceBytes]),
        [['alpha-fixture','0'],['beta-fixture','50000000000']]);
      const transferPage = await readPage();
      assert.match(transferPage, /data-neon-transfer-total="4\.5"/);
      assert.match(transferPage, /data-neon-transfer-project="alpha-fixture"/);
      await setState('2026-12-06T09:02:00.000Z', 'cycle-transfer-gap');
      assert.equal((await (await cycleReview('2026-12-05')).json()).type, 'success');
      const afterGapReads = await reads();
      assert.deepEqual(afterGapReads.slice(openReads.length).map(row=>row.path),
        [organizationPath,authPath,inventoryPath,consumptionPath]);
      openReads = afterGapReads;
      const gapped = await transferRead();
      assert.equal(gapped.total, null);
      assert.equal(gapped.daily[2].publicTransfer.estimatedCost, null);
      assert.deepEqual(gapped.daily[3].publicTransfer.estimatedCost, usd('1.8'));
      assert.equal(gapped.projects[0].remainingPublicAllowanceBytes, '0');
      const forecastQuoteAt = '2026-12-06T09:03:00.000Z';
      await setState(forecastQuoteAt, 'cycle-open');
      assert.equal((await (await cycleReview('2026-12-05')).json()).type, 'success');
      openReads = await reads();
      const noBoundary = await predictionRead(forecastQuoteAt);
      assert.deepEqual(noBoundary, {forecast:{state:'unavailable',reason:'unconfirmed_boundary'},backtest:null});
      const quoteForForecast = await transferRead();
      assert.deepEqual(quoteForForecast.projects[0].publicDailyBytes.slice(0,3), ['400000000000','150000000000','0']);
      const inventoryAt = '2026-12-06T09:04:00.000Z';
      const detailAt = '2026-12-06T09:05:00.000Z';
      await DB.batch([
        DB.prepare('UPDATE connections SET resource_inventory_at = ? WHERE id = ?').bind(inventoryAt, connectionId),
        ...['alpha-fixture','beta-fixture'].flatMap(id => [
          DB.prepare('INSERT INTO collection_resources (connection_id,resource_id,name,seen_at) VALUES (?,?,?,?)')
            .bind(connectionId, 'project/' + id, id, inventoryAt),
          DB.prepare(`INSERT INTO metric_current
            (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
              observed_at,period_start,period_end,reset_at)
            VALUES (?,?,'neon.billing_period_compute_unit_seconds','period_total',?,'compute_unit_seconds','api',
              'actual','resource','complete',?,?,?,?)`)
            .bind(connectionId, 'project/' + id, id === 'alpha-fixture' ? '28800' : '0', detailAt, cycleStart, cycleEnd, cycleEnd),
          DB.prepare(`INSERT INTO metric_current
            (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
              observed_at,period_start,period_end,reset_at)
            VALUES (?,?,'neon.billing_period_data_transfer_bytes','period_total',?,'bytes','api',
              'actual','resource','complete',?,?,?,?)`)
            .bind(connectionId, 'project/' + id, id === 'alpha-fixture' ? '0' : '1000000000000', detailAt, cycleStart, cycleEnd, cycleEnd)
        ])
      ]);
      const issuedAt = '2026-12-06T09:06:00.000Z';
      await setState(issuedAt, 'cycle-open');
      assert.equal((await request(cyclePath)).status, 401);
      const before = await cycleRead(issuedAt);
      assert.equal(before.forecast.state, 'ready');
      assert.equal(before.forecast.observedDays, 8);
      assert.deepEqual(before.forecast.forecast, usd('1.06'));
      assert.equal(before.backtest, null);
      const prediction = await predictionRead(issuedAt);
      assert.equal(prediction.backtest, null);
      assert.equal(prediction.forecast.state, 'ready');
      assert.deepEqual([prediction.forecast.periodEnd,prediction.forecast.observedDays,prediction.forecast.remainingDays], [cycleEnd,8,2]);
      const [alpha,beta] = prediction.forecast.projects;
      assert.equal(alpha.observedBytes, '550000000000', 'daily public evidence wins over the snapshot counter');
      assert.equal(beta.observedBytes, '450000000000', 'approximate combined transfer only supplies term metadata');
      assert.equal(alpha.observedExceedDate, '2026-11-29');
      assert.equal(beta.predictedExceedDate, null);
      assert.match(prediction.forecast.projectedOverage.amount, /^8\.357142857/);
      const forecastPage = await readPage();
      assert.match(forecastPage, /data-neon-transfer-forecast/);
      assert.match(forecastPage, /data-neon-transfer-forecast-project="alpha-fixture"/);
      assert.match(await readPage(), /data-neon-compute-cycle-total="1\.06"/);
      assert.equal((await capture(viewer)).status, 403);
      assert.deepEqual(await issues(), []);
      const firstCapture = await (await capture(admin)).json();
      assert.equal(firstCapture.type, 'success');
      assert.equal(parse(firstCapture.data).cycleRecorded, true);
      const frozen = await issues();
      assert.equal(frozen.length, 1);
      assert.equal(frozen[0].issued_at, issuedAt);
      assert.equal(frozen[0].outcome, null);
      const freeAt = '2026-12-06T09:07:00.000Z';
      await DB.prepare(`INSERT INTO neon_free_compute_plans (connection_id,generation,scan_started_at,plan,last_confirmed_free_at)
        SELECT id,generation,?1,'free',?1 FROM connections WHERE id=?2`).bind(freeAt,connectionId).run();
      await setState(freeAt, 'cycle-open');
      assert.deepEqual(await predictionRead(freeAt), {forecast:{state:'unavailable',reason:'unconfirmed_boundary'},backtest:null});
      const scanLater = '2026-12-06T09:08:00.000Z';
      await DB.prepare("UPDATE neon_free_compute_plans SET plan='unconfirmed',scan_started_at=? WHERE connection_id=?")
        .bind(scanLater,connectionId).run();
      await setState(scanLater, 'cycle-open');
      assert.deepEqual(await predictionRead(scanLater), {forecast:{state:'unavailable',reason:'unconfirmed_boundary'},backtest:null});
      const confirmedLater = '2026-12-06T09:09:00.000Z';
      await DB.prepare("UPDATE neon_free_compute_plans SET plan='other',scan_started_at=? WHERE connection_id=?")
        .bind(confirmedLater,connectionId).run();
      await setState(confirmedLater, 'cycle-open');
      assert.deepEqual(await predictionRead(confirmedLater), {forecast:{state:'unavailable',reason:'unconfirmed_boundary'},backtest:null});
      const laterAt = '2026-12-06T09:15:00.000Z';
      await setState(laterAt, 'cycle-open');
      const later = await cycleRead(laterAt);
      assert.equal(later.backtest.issuedAt, issuedAt);
      assert.equal(later.backtest.score, null);
      const retry = await (await capture(admin)).json();
      assert.equal(retry.type, 'failure');
      assert.equal(retry.status, 409);
      assert.deepEqual(await issues(), frozen);
      assert.deepEqual(await reads(), openReads);

      const closedAt = '2026-12-08T03:00:00.000Z';
      await setState(closedAt, 'cycle-closed');
      assert.equal((await (await cycleReview('2026-12-07')).json()).type, 'success');
      const closedReads = await reads();
      assert.deepEqual(closedReads.slice(openReads.length).map(row => row.path), [organizationPath, authPath, inventoryPath, consumptionPath]);
      const after = await cycleRead(closedAt);
      assert.equal(after.forecast, null);
      assert.deepEqual(after.backtest.score, {
        periodStart: cycleStart, periodEnd: cycleEnd, issuedAt, observedAt: closedAt,
        predicted: usd('1.06'), actual: usd('1.484'), absoluteError: usd('0.424')
      });
      const replay = await predictionRead(closedAt);
      assert.equal(replay.forecast, null);
      assert.equal(replay.backtest.checkpointDate, '2026-12-05');
      assert.equal(replay.backtest.observedAt, closedAt);
      assert.deepEqual(replay.backtest.projects.map(row=>[row.id,row.actualExceedDate,row.actualOverage.amount,row.absoluteDayError]),
        [['alpha-fixture','2026-11-29','4.5',0],['beta-fixture','2026-12-06','2.25',1]]);
      assert.match(await readPage(), /data-neon-transfer-backtest/);
      const [scored] = await issues();
      assert.equal(scored.forecast, frozen[0].forecast);
      assert.deepEqual(JSON.parse(scored.outcome), after.backtest.score);
      assert.deepEqual(JSON.parse(await DB.prepare('SELECT quote FROM neon_compute_quotes WHERE connection_id = ?')
        .bind(connectionId).first('quote')), legacyQuote);
      assert.deepEqual(JSON.parse(await DB.prepare('SELECT forecast FROM neon_compute_cycle_issues WHERE connection_id = ?')
        .bind(connectionId).first('forecast')), legacyForecast);
      assert.deepEqual(await reads(), closedReads);
      const lastCompute = await rest();
      const lastStorage = await storageRead();
      const lastTransfer = await transferRead();
      await setState('2026-12-08T03:05:00.000Z', 'revoke-at-save');
      const revoked = await (await check()).json();
      const remaining = await DB.prepare("SELECT COUNT(*) AS n FROM workspace_member_sessions WHERE member_id='neon-fixture-admin'").first('n');
      assert.equal(remaining, 0, 'the fixture revoked the session before the write reached D1');
      assert.equal(revoked.status, 403, 'revocation immediately before the atomic save prevents both writes');
      assert.deepEqual(await rest(), lastCompute);
      assert.deepEqual(await storageRead(), lastStorage);
      assert.deepEqual(await transferRead(), lastTransfer);
      const afterRevocation = await reads();
      assertPages(afterRevocation.slice(closedReads.length), 'revoke-at-save');
      const scaleAt = '2026-12-08T03:10:00.000Z';
      await setState(scaleAt, 'scale-midcycle');
      assert.equal((await (await check(owner)).json()).type, 'success');
      const scaleTransfer = await transferRead();
      assert.equal(scaleTransfer.plan, 'scale');
      assert.equal(scaleTransfer.total, null);
      assert.equal(scaleTransfer.publicTransfer.state, 'opening_required');
      assert.deepEqual(scaleTransfer.privateTransfer, { state:'ready',observedBytes:'4000000000',reported:4,expected:4,
        billableBytes:'4000000000',estimatedCost:usd('0.04') });
      assert.deepEqual(scaleTransfer.daily[1].privateTransfer.estimatedCost, usd('0'));
      const afterScale = await reads();
      assertPages(afterScale.slice(afterRevocation.length), 'scale-midcycle');
      await DB.prepare('UPDATE connections SET generation = generation + 1 WHERE id = ?').bind(connectionId).run();
      assert.deepEqual(await cycleRead(scaleAt), {forecast:null, backtest:null});
      assert.equal(await transferRead(), null);
      assert.deepEqual(await predictionRead(scaleAt), {forecast:null,backtest:null});
      assert.deepEqual(await reads(), afterScale);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
