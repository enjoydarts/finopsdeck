import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const organizationId = 'org-neon-fixture';
const apiKey = 'neon-fixture-token';
const projectIds = ['alpha-fixture', 'beta-fixture', 'delta-fixture', 'gamma-fixture'];
const extraProjectId = 'zeta-fixture';
const consumptionPath = '/api/v2/consumption_history/v2/projects';
const cursor = 'next+/=page&value';
const finalCursor = 'final-page';
const metricId = 'neon.compute_unit_seconds';
const day = '2026-11-29';
const historyDay = '2026-11-19';
const mixedHistoryDay = '2026-11-18';
const window = date => [date + 'T00:00:00.000Z', new Date(Date.parse(date) + 86_400_000).toISOString()];
const token = () => randomBytes(32).toString('base64url');

function fixtureWorker(main) {
  return `
    import worker from ${JSON.stringify('./' + basename(main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.state.now_ms ?? ActualDate.now(); }
    };
    const withState = name => async (event, env, ctx) => {
      const state = await env.DB.prepare(name === 'queue'
        ? 'UPDATE fixture_neon_state SET invocation=invocation+1 RETURNING *'
        : 'SELECT * FROM fixture_neon_state').first();
      return context.run({ db: env.DB, state }, () => worker[name](event, env, ctx));
    };
    export default { ...worker, fetch: withState('fetch'), queue: withState('queue'), scheduled: withState('scheduled') };

    const projectIds = ${JSON.stringify(projectIds)};
    const extraProjectId = ${JSON.stringify(extraProjectId)};
    const organizationId = ${JSON.stringify(organizationId)};
    const path = ${JSON.stringify(consumptionPath)};
    const cursor = ${JSON.stringify(cursor)};
    const finalCursor = ${JSON.stringify(finalCursor)};
    const project = id => ({ id, name: id, org_id: organizationId });
    function usage(id, value, [timeframe_start, timeframe_end]) {
      return { project_id: id, periods: [{ consumption: [{
        timeframe_start, timeframe_end, metrics: [{ metric_name: 'compute_unit_seconds', value }]
      }] }] };
    }
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== 'GET' || request.redirect !== 'manual' || url.origin !== 'https://console.neon.tech' ||
          request.headers.get('authorization') !== ${JSON.stringify('Bearer ' + apiKey)}) {
        throw new Error('Unexpected upstream request in Neon consumption test');
      }
      const { db, state } = context.getStore();
      await db.prepare('INSERT INTO fixture_neon_requests VALUES (?,?,?,?)')
        .bind(state.mode, state.invocation, url.pathname, url.search).run();
      if (url.pathname === '/api/v2/organizations/' + organizationId && !url.search) {
        return Response.json({id:organizationId,plan:'launch',managed_by:'console'});
      }
      if (url.pathname === '/api/v2/projects' && url.searchParams.get('org_id') === organizationId) {
        if (state.mode === 'multi') {
          if (url.searchParams.get('cursor') === 'last-project') return Response.json({ projects: [project(extraProjectId)] });
          return Response.json({ projects: projectIds.map(project), pagination: { cursor: 'last-project' } });
        }
        if (state.mode === 'short') return Response.json({ projects: projectIds.slice(0, 3).map(project) });
        return Response.json({ projects: projectIds.map(project) });
      }
      const id = url.pathname.slice('/api/v2/projects/'.length);
      if (url.pathname.startsWith('/api/v2/projects/') && [...projectIds, extraProjectId].includes(id)) {
        return Response.json({ project: { ...project(id), history_retention_seconds: 86400, synthetic_storage_size: 0,
          owner: { subscription_type: 'launch_v3' } } });
      }
      if (url.pathname !== path) throw new Error('Unexpected upstream route ' + url.pathname);
      const page = url.searchParams.get('cursor');
      const scope = url.searchParams.get('project_ids');
      if (state.mode === 'history') {
        const dates = ${JSON.stringify(window(historyDay))};
        const index = page === null ? 0 : Number(page) - 1;
        if (!projectIds[index]) throw new Error('Unexpected history cursor ' + page);
        return Response.json({ projects: [usage(projectIds[index], index + 40, dates)],
          pagination: index < 3 ? { cursor: String(index + 2) } : {} });
      }
      if (state.mode === 'history-mixed') {
        const dates = ${JSON.stringify(window(mixedHistoryDay))};
        return Response.json({ projects: scope === extraProjectId ? [usage(extraProjectId, 50, dates)] : [] });
      }
      if (state.mode === 'history-recovery') {
        const dates = ${JSON.stringify(window(mixedHistoryDay))};
        if (scope === extraProjectId) {
          return state.invocation === 2 ? new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
            : Response.json({ projects: [usage(extraProjectId, 55, dates)] });
        }
        return Response.json({ projects: projectIds.map((id, index) => usage(id, 51 + index, dates)) });
      }
      if (state.mode === 'empty') return Response.json({ projects: [] });
      const dates = ${JSON.stringify(window(day))};
      if (state.mode === 'complete' && scope === projectIds[3]) {
        return Response.json({ projects: [usage(projectIds[3], 4, dates)] });
      }
      if (state.mode === 'multi' && scope === [projectIds[3], extraProjectId].join(',')) {
        return Response.json({ projects: [usage(extraProjectId, 14, dates), usage(projectIds[3], 13, dates)] });
      }
      const values = { complete: [0, 2, 3], short: [8, 9], multi: [11, 12] }[state.mode];
      const cursors = [null, cursor, finalCursor];
      const index = cursors.indexOf(page);
      if (index < 0 || index >= values.length) throw new Error('Unexpected consumption cursor ' + page);
      return Response.json({ projects: [usage(projectIds[index], values[index], dates)],
        pagination: index + 1 < values.length ? { cursor: cursors[index + 1] } : {} });
    };
  `;
}

test('Neon queue persists project consumption across exact daily pages', { timeout: 60_000 }, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-neon-consumption-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  const setupToken = token();
  await cp(dirname(built), bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  const fixture = join(bundle, 'neon-fixture.mjs');
  await writeFile(fixture, fixtureWorker(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({
    root, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: token() } }]
  });

  try {
    const base = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const { DB } = await worker.getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const initialAt = '2026-11-30T09:30:00.000Z';
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_neon_state (now_ms INTEGER, invocation INTEGER, mode TEXT)'),
      DB.prepare("INSERT INTO fixture_neon_state VALUES (?,0,'complete')").bind(Date.parse(initialAt)),
      DB.prepare('CREATE TABLE fixture_neon_requests (mode TEXT, invocation INTEGER, path TEXT, query TEXT)')
    ]);
    const setup = await server.fetch(base + '/setup', {
      method: 'POST', redirect: 'manual', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' })
    });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    const post = async (path, fields) => {
      const response = await server.fetch(base + path, { method: 'POST', redirect: 'manual',
        headers: { origin: base, cookie, accept: 'application/json', 'x-sveltekit-action': 'true' },
        body: new URLSearchParams(fields) });
      assert.equal(response.status, 200, path);
      assert.equal((await response.json()).type, 'success', path);
    };
    const settled = async query => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const row = await query.first();
        if (row) return row;
        await delay(100);
      }
      assert.fail('Neon queue did not settle');
    };
    const collected = async at => settled(DB.prepare(`SELECT id, status, last_error, collection_sources FROM connections
      WHERE provider_id='neon' AND status<>'pending' AND lease_token IS NULL AND last_attempt_at=?`).bind(Date.parse(at)));
    const assertSource = (row, status, sourceStatus, error = null) => {
      assert.deepEqual([row.status, row.last_error], [status, error]);
      assert.deepEqual(JSON.parse(row.collection_sources).find(source => source.id === 'consumption'),
        { id: 'consumption', status: sourceStatus, ...(error ? { error } : {}) });
    };
    const setMode = (mode, at) => DB.prepare('UPDATE fixture_neon_state SET mode=?,now_ms=?,invocation=0').bind(mode, Date.parse(at)).run();
    const resume = async retryAt => {
      const resumedAt = new Date(retryAt + 1);
      await DB.prepare('UPDATE fixture_neon_state SET now_ms=?').bind(resumedAt.getTime()).run();
      assert.equal((await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: resumedAt })).outcome, 'ok');
      return resumedAt.toISOString();
    };
    const assertRequests = async (mode, date, partitions, maxRequests) => {
      const { results } = await DB.prepare('SELECT invocation,path,query FROM fixture_neon_requests WHERE mode=? ORDER BY rowid')
        .bind(mode).all();
      const pages = results.filter(row => row.path === consumptionPath);
      const organizationPath = '/api/v2/organizations/' + organizationId;
      const history = mode.startsWith('history');
      const paths = history ? [consumptionPath]
        : [consumptionPath, organizationPath, '/api/v2/projects', ...[...projectIds, extraProjectId].map(id => '/api/v2/projects/' + id)];
      assert.ok(results.every(row => paths.includes(row.path)), 'only scoped organization and project endpoints are read');
      assert.equal(results.filter(row=>row.path === organizationPath).length,history ? 0 : 1);
      for (const requests of Map.groupBy(results, row => row.invocation).values()) {
        assert.ok(requests.length <= maxRequests, 'a queue invocation stays within the request budget');
      }
      const groups = [...Map.groupBy(pages, row => row.invocation).values()];
      assert.equal(groups.length, partitions.length);
      for (const [index, group] of groups.entries()) {
        const { ids, cursors } = partitions[index];
        const queries = group.map(row => new URLSearchParams(row.query));
        assert.deepEqual(queries.map(query => query.get('cursor')), cursors);
        if (!mode.startsWith('history')) {
          const details = results.filter(row => row.invocation === group[0].invocation && row.path.startsWith('/api/v2/projects/'));
          assert.deepEqual(details.map(row => row.path).sort(), ids.map(id => '/api/v2/projects/' + id).sort());
        }
        for (const query of queries) {
          assert.deepEqual(['org_id', 'project_ids', 'granularity', 'from', 'to'].map(key => query.get(key)),
            [organizationId, ids.join(','), 'daily', ...window(date)]);
          assert.equal(query.get('metrics'), queries[0].get('metrics'));
          assert.ok(query.get('metrics')?.split(',').includes('compute_unit_seconds'));
        }
      }
    };

    await post('/connections/new/neon?/connect', { label: 'Neon paid fixture', organizationId, apiKey });
    const first = await collected(initialAt);
    const connectionId = first.id;
    const readUsage = async at => (await DB.prepare(`SELECT resource_id,value,coverage,completeness,period_start,period_end
      FROM observations WHERE connection_id=? AND metric_id=? AND observed_at=? ORDER BY resource_id`)
      .bind(connectionId, metricId, at).all()).results;
    const expectedUsage = (date, values, ids = projectIds) => values.map((value, index) => ({
      resource_id: 'project/' + ids[index], value, coverage: 'resource', completeness: 'complete',
      period_start: window(date)[0], period_end: window(date)[1]
    }));
    const firstSnapshotPartition = projectIds.slice(0, 3);
    const lastSnapshotProject = projectIds.slice(3);
    assertSource(first, 'connected', 'available');
    assert.deepEqual(await readUsage(initialAt), expectedUsage(day, ['0', '2', '3', '4']));
    await assertRequests('complete', day, [
      { ids: firstSnapshotPartition, cursors: [null, cursor, finalCursor] },
      { ids: lastSnapshotProject, cursors: [null] }
    ], 6);

    const historyAt = '2026-11-30T09:40:00.000Z';
    await setMode('history', historyAt);
    await post('/connections/' + connectionId + '?/history', { from: historyDay, to: historyDay });
    const backfill = await settled(DB.prepare("SELECT last_error FROM connection_backfills WHERE connection_id=? AND status='completed'")
      .bind(connectionId));
    assert.equal(backfill.last_error, null);
    assert.deepEqual(await readUsage(historyAt), expectedUsage(historyDay, ['40', '41', '42', '43']));
    await assertRequests('history', historyDay, [{ ids: projectIds, cursors: [null, '2', '3', '4'] }], 4);

    const shortAt = '2026-11-30T09:50:00.000Z';
    await setMode('short', shortAt);
    await post('/connections?/collect', { connectionId });
    assertSource(await collected(shortAt), 'partial', 'unavailable', 'upstream_error');
    assert.deepEqual(await readUsage(shortAt), expectedUsage(day, ['8', '9']));
    const overview = await server.fetch(base + '/connections/' + connectionId, { headers: { cookie, accept: 'text/html' } });
    assert.equal(overview.status, 200);
    const html = await overview.text();
    assert.match(html, /<dd>\s*Provider request failed\b/);
    assert.match(html, /<dt>Usage analytics<\/dt>\s*<dd>Unavailable\b/);
    await assertRequests('short', day, [{ ids: firstSnapshotPartition, cursors: [null, cursor] }], 6);

    const emptyAt = '2026-11-30T10:00:00.000Z';
    await setMode('empty', emptyAt);
    await post('/connections?/collect', { connectionId });
    assertSource(await collected(emptyAt), 'connected', 'no_data');
    assert.deepEqual(await readUsage(emptyAt), []);
    await assertRequests('empty', day, [
      { ids: firstSnapshotPartition, cursors: [null] },
      { ids: lastSnapshotProject, cursors: [null] }
    ], 6);

    const legacyMetric = 'neon.current_synthetic_storage_bytes';
    const legacyProject = 'project/' + projectIds[0];
    const readLegacy = table => DB.prepare(`SELECT value FROM ${table} WHERE connection_id=? AND metric_id=? AND resource_id=?`)
      .bind(connectionId, legacyMetric, legacyProject).first('value');
    await DB.batch(['metric_current', 'observations'].map(table => DB.prepare(`INSERT INTO ${table}
      (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,observed_at)
      VALUES (?,?,?,'gauge','512','bytes','api','actual','resource','complete',?)`)
      .bind(connectionId, legacyProject, legacyMetric, initialAt)));

    const multiAt = '2026-11-30T23:59:45.000Z';
    await setMode('multi', multiAt);
    await post('/connections?/collect', { connectionId });
    const retry = await settled(DB.prepare(`SELECT retry_not_before FROM connections
      WHERE id=? AND status='pending' AND last_error='upstream_error' AND lease_token IS NULL AND retry_not_before>?`)
      .bind(connectionId, Date.parse(multiAt)));
    const resumedAt = await resume(retry.retry_not_before);
    assert.equal(resumedAt.slice(0, 10), '2026-12-01');
    const multi = await collected(resumedAt);
    const resumedProjects = [...lastSnapshotProject, extraProjectId];
    await assertRequests('multi', day, [
      { ids: firstSnapshotPartition, cursors: [null, cursor] },
      { ids: resumedProjects, cursors: [null] }
    ], 6);
    assert.deepEqual(await readUsage(multiAt), expectedUsage(day, ['11', '12']));
    assert.deepEqual(await readUsage(resumedAt), expectedUsage(day, ['13', '14'], resumedProjects));
    assertSource(multi, 'partial', 'unavailable', 'upstream_error');
    assert.equal(await readLegacy('metric_current'), null);
    assert.equal(await readLegacy('observations'), '512');

    const historyPartitionReady = () => settled(DB.prepare(`SELECT h.after_resource FROM connection_backfills h
      JOIN connections c ON c.id=h.connection_id WHERE c.id=? AND h.next_date=? AND h.status='pending'
        AND h.last_error IS NULL AND h.after_resource IS NOT NULL AND c.lease_token IS NULL`).bind(connectionId, mixedHistoryDay));
    const mixedHistoryAt = '2026-12-01T00:02:00.000Z';
    await setMode('history-mixed', mixedHistoryAt);
    await post('/connections/' + connectionId + '?/history', { from: mixedHistoryDay, to: mixedHistoryDay });
    await historyPartitionReady();
    const mixedHistoryContinuedAt = await resume(Date.parse(mixedHistoryAt));
    const mixedHistory = await settled(DB.prepare(`SELECT status,last_error,next_date FROM connection_backfills
      WHERE connection_id=? AND end_date=? AND status<>'pending'`).bind(connectionId, mixedHistoryDay));
    assert.deepEqual(mixedHistory, { status: 'failed', last_error: 'upstream_error', next_date: mixedHistoryDay });
    assert.deepEqual(await readUsage(mixedHistoryAt), []);
    assert.deepEqual(await readUsage(mixedHistoryContinuedAt), expectedUsage(mixedHistoryDay, ['50'], [extraProjectId]));
    await assertRequests('history-mixed', mixedHistoryDay, [
      { ids: projectIds, cursors: [null] },
      { ids: [extraProjectId], cursors: [null] }
    ], 4);

    const recoveryAt = '2026-12-01T00:04:00.000Z';
    await setMode('history-recovery', recoveryAt);
    await post('/connections/' + connectionId + '?/history', { from: mixedHistoryDay, to: mixedHistoryDay });
    await historyPartitionReady();
    await resume(Date.parse(recoveryAt));
    const historyRetry = await settled(DB.prepare(`SELECT c.retry_not_before FROM connections c
      JOIN connection_backfills h ON h.connection_id=c.id
      WHERE c.id=? AND h.next_date=? AND h.status='pending' AND h.last_error='rate_limited'
        AND c.lease_token IS NULL AND c.retry_not_before>?`).bind(connectionId, mixedHistoryDay, Date.parse(recoveryAt)));
    const historyResumedAt = await resume(historyRetry.retry_not_before);
    const recovered = await settled(DB.prepare(`SELECT status,last_error FROM connection_backfills
      WHERE connection_id=? AND end_date=? AND status<>'pending'`).bind(connectionId, mixedHistoryDay));
    assert.deepEqual(recovered, { status: 'completed', last_error: null });
    assert.deepEqual(await readUsage(recoveryAt), expectedUsage(mixedHistoryDay, ['51', '52', '53', '54']));
    assert.deepEqual(await readUsage(historyResumedAt), expectedUsage(mixedHistoryDay, ['55'], [extraProjectId]));
    await assertRequests('history-recovery', mixedHistoryDay, [
      { ids: projectIds, cursors: [null] },
      { ids: [extraProjectId], cursors: [null] },
      { ids: [extraProjectId], cursors: [null] }
    ], 4);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
