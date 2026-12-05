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
import { openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const built = new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const metric = 'openai.daily_cost';
const setupAt = '2026-03-03T12:00:00.000Z';
const future = Date.parse('2026-04-01T00:00:00.000Z');
const selected = { id: '0b000000-0000-4000-8000-000000000001', label: 'Synthetic OpenAI organization', key: 'fixture-openai-primary' };
const other = { id: '0b000000-0000-4000-8000-000000000002', label: 'Secondary OpenAI organization', key: 'fixture-openai-secondary' };
const openRouterId = '0b000000-0000-4000-8000-000000000003';
const anthropicId = '0b000000-0000-4000-8000-000000000004';
const slack = 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/openai-test-endpoint';
const anomalyDay = '2026-03-02';
const baseline = '1.125000000000000001';
const spike = '24.125000000000000002';
const delta = '23.000000000000000001';
const baselineDays = ['2026-02-23', '2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01'];
const amounts = {
  '2026-02-22': ['eur', '9000'],
  ...Object.fromEntries(baselineDays.map(day => [day, ['usd', baseline]])),
  [anomalyDay]: ['usd', spike],
  '2026-03-03': ['usd', '0'],
  '2026-03-04': ['eur', '9000'],
  '2026-03-06': ['usd', '-0.5'],
  '2026-03-07': ['usd', '0'],
  '2026-03-08': ['usd', '1']
};

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./' + basename(entrypoint))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const bindings = new AsyncLocalStorage();
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return bindings.getStore()?.now ?? RealDate.now(); }
    };
    const databasesWithClock = new WeakSet();
    const clocked = handler => async (event, env, ctx) => {
      const db = env.DB;
      if (!databasesWithClock.has(db)) {
        const prepare = db.prepare.bind(db);
        db.prepare = sql => prepare(sql.includes('INSERT INTO utc_forecast_samples') ? sql.replaceAll(
          "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
          "(SELECT strftime('%Y-%m-%dT%H:%M:%fZ',at_ms/1000.0,'unixepoch') FROM fixture_clock)"
        ) : sql);
        databasesWithClock.add(db);
      }
      const now = await env.DB.prepare('SELECT at_ms FROM fixture_clock').first('at_ms');
      const result = await bindings.run({ DB: env.DB, now }, () => worker[handler](event, env, ctx));
      if (handler === 'queue') {
        for (const { body } of event.messages) {
          await env.DB.prepare('INSERT INTO fixture_jobs VALUES (?, ?, ?)')
            .bind(body.connectionId, body.observedAt, body.historyDate ?? null).run();
        }
      }
      return result;
    };
    export default { ...worker, fetch: clocked('fetch'), queue: clocked('queue'), scheduled: clocked('scheduled') };

    const accounts = new Map(${JSON.stringify([selected, other].map(({ id, key }) => ['Bearer ' + key, id]))});
    const amounts = ${JSON.stringify(amounts)};
    const secondsPerDay = 86400;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const { DB, now } = bindings.getStore();
      if (request.method === 'POST' && url.href === ${JSON.stringify(slack)}) {
        const { text } = await request.json();
        await DB.prepare('INSERT INTO fixture_deliveries VALUES (?)').bind(text).run();
        return new Response('ok');
      }
      const account = accounts.get(request.headers.get('authorization'));
      if (request.method !== 'GET' || url.origin !== 'https://api.openai.com' || !account) {
        throw new Error('Unexpected upstream request in OpenAI fixture');
      }
      if (url.pathname === '/v1/organization/spend_limit' && !url.search) {
        return Response.json({ object: 'organization.spend_limit', interval: 'month', currency: 'USD', enforcement: { status: 'inactive' } });
      }
      if (url.pathname === '/v1/organization/spend_alerts' && url.search === '?limit=100') {
        return Response.json({ object: 'list', data: [], has_more: false });
      }
      const start = Number(url.searchParams.get('start_time'));
      const end = Number(url.searchParams.get('end_time'));
      const days = (end - start) / secondsPerDay;
      if (!Number.isSafeInteger(start) || start % secondsPerDay || ![1, 31].includes(days) ||
        url.searchParams.size !== 4 || url.searchParams.get('bucket_width') !== '1d' ||
        url.searchParams.get('limit') !== String(days)) {
        throw new Error('Unexpected OpenAI reporting window or grouping');
      }
      const bucket = (timestamp, results) => '{"object":"bucket","start_time":' + timestamp +
        ',"end_time":' + (timestamp + secondsPerDay) + ',"results":' + results + '}';
      if (url.pathname.startsWith('/v1/organization/usage/')) {
        return new Response('{"object":"page","has_more":false,"next_page":null,"data":[' + bucket(start, '[]') + ']}',
          { headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname !== '/v1/organization/costs') throw new Error('Unexpected OpenAI endpoint');
      await DB.prepare('INSERT INTO fixture_cost_reads VALUES (?, ?, ?)').bind(account, start, end).run();
      const buckets = [];
      for (let timestamp = start; timestamp < end; timestamp += secondsPerDay) {
        const day = new Date(timestamp * 1000).toISOString().slice(0, 10);
        // The provider initially reports March 5 and later omits it from a successful reread.
        const reading = day === '2026-03-05' && now < RealDate.parse('2026-03-07T00:00:00.000Z') ? ['usd', '0'] : amounts[day];
        if (!reading) continue;
        const [currency, value] = reading;
        const fields = { object: 'organization.costs.result', organization_id: 'fixture-organization',
          line_item: null, project_id: null, api_key_id: null, api_source: null, user_id: null, model: null };
        // Write the decimal as a JSON number without rounding it in the fixture.
        const result = JSON.stringify(fields).slice(0, -1) + ',"amount":{"currency":' + JSON.stringify(currency) + ',"value":' + value + '}}';
        buckets.push(bucket(timestamp, '[' + result + ']'));
      }
      return new Response('{"object":"page","has_more":false,"next_page":null,"data":[' + buckets.join(',') + ']}',
        { headers: { 'content-type': 'application/json' } });
    };
  `;
}

test('OpenAI reported cost tracking opens and resolves a dated incident for the selected organization', { timeout: 60_000 }, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-openai-incidents-'));
  const builtDir = dirname(fileURLToPath(built));
  const bundle = join(root, 'worker');
  const fixture = join(bundle, 'upstream-fixture.mjs');
  const configPath = join(root, 'wrangler.json');
  await cp(builtDir, bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  await writeFile(fixture, workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(builtDir, config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({ root, workers: [{
    configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: encryptionKey }
  }] });
  try {
    const base = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const { DB } = await worker.getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_clock (at_ms INTEGER NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_jobs (connection_id TEXT NOT NULL, observed_at TEXT NOT NULL, history_date TEXT)'),
      DB.prepare('CREATE TABLE fixture_deliveries (message TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_cost_reads (connection_id TEXT NOT NULL, starts INTEGER NOT NULL, ends INTEGER NOT NULL)'),
      DB.prepare('INSERT INTO fixture_clock VALUES (?)').bind(Date.parse(setupAt))
    ]);
    const setClock = at => DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(at)).run();
    const request = (path, options) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...options });
    const setup = await request('/setup', { method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'Asia/Tokyo', displayCurrency: 'USD' }) });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    await DB.prepare('UPDATE sessions SET expires_at=?').bind(future).run();
    const action = async (path, fields, status = 200) => {
      const response = await request(path, { method: 'POST',
        headers: { origin: base, cookie, accept: 'application/json', 'x-sveltekit-action': 'true' }, body: new URLSearchParams(fields) });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      assert.equal(result.type, status === 200 ? 'success' : 'failure', JSON.stringify(result));
    };
    const browser = async path => {
      const response = await request(path, { headers: { cookie, accept: 'text/html' } });
      assert.equal(response.status, 200, path);
      return (await response.text()).replaceAll(/<!--[\s\S]*?-->/g, '');
    };
    const insert = DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,?,?,'connected',?,?)`);
    for (const { id, label, key } of [selected, other]) {
      await DB.batch([
        insert.bind(id, 'openai', label, setupAt, future),
        DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
          .bind(id, await encryptCredentials(encryptionKey, id, { apiKey: key }))
      ]);
    }
    await insert.bind(openRouterId, 'openrouter', 'Synthetic OpenRouter account', setupAt, future).run();

    const runCron = async at => {
      await setClock(at);
      const result = await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: new Date(at) });
      assert.equal(result.outcome, 'ok');
    };
    const finished = async (id, at, historyDate = null) => {
      const job = DB.prepare(`SELECT 1 FROM fixture_jobs
        WHERE connection_id=? AND observed_at=? AND history_date IS ?`).bind(id, at, historyDate);
      for (let attempt = 0; attempt < 80; attempt++) {
        if (await job.first()) return;
        await delay(100);
      }
      assert.fail(`Collection for ${id} at ${at} (${historyDate ?? 'snapshot'}) did not finish`);
    };
    const assertSnapshot = async (id, at) => {
      await finished(id, at);
      const row = await DB.prepare(`SELECT status,last_error,last_collected_at FROM connections WHERE id=?`).bind(id).first();
      assert.deepEqual(row, { status: 'connected', last_error: null, last_collected_at: at });
      await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(future, id).run();
    };
    const snapshot = async (at, id = selected.id) => {
      await setClock(at);
      await action('/connections?/collect', { connectionId: id });
      await assertSnapshot(id, at);
    };
    const progress = () => DB.prepare(`SELECT connection_id,currency,pending_day,last_assessed_day
      FROM cost_anomaly_progress WHERE metric_id=? ORDER BY connection_id,currency`).bind(metric).all().then(result => result.results);
    const incidents = () => DB.prepare(`SELECT id,connection_id,currency,opening_assessment,recovery_threshold,opened_day,healthy_days,resolved_day
      FROM cost_anomaly_incidents WHERE metric_id=? ORDER BY opened_day`).bind(metric).all().then(result => result.results);
    const notices = () => DB.prepare(`SELECT anomaly_incident_id AS incident,state,channel FROM notification_outbox
      WHERE anomaly_incident_id IS NOT NULL ORDER BY id`).all().then(result => result.results);
    const deliveries = () => DB.prepare('SELECT message FROM fixture_deliveries ORDER BY rowid').all()
      .then(result => result.results.map(({ message }) => message));
    const receipt = (id, day) => DB.prepare(`SELECT reported_cost AS amount,billed_cost AS billed,billing_currency AS currency,
      observed_at AS observedAt FROM cost_records WHERE connection_id=? AND metric_id=? AND source_ref=?
      AND charge_period_start=? ORDER BY observed_at DESC LIMIT 1`)
      .bind(id, metric, openaiOrganizationCostRef, day + 'T00:00:00.000Z').first();
    const rulesPath = '/alerts/rules?/saveOpenAIAnomaly';
    const selectConnection = id => action(rulesPath, { openAIConnectionId: id });
    const providerSettings = () => DB.prepare(`SELECT openai_connection_id,openrouter_connection_id,enabled
      FROM cost_anomaly_notification_settings WHERE id=1`).first();

    await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(Date.parse(setupAt), selected.id).run();
    await runCron(setupAt);
    await assertSnapshot(selected.id, setupAt);
    assert.deepEqual(await receipt(selected.id, anomalyDay), { amount: spike, billed: null, currency: 'USD', observedAt: setupAt });
    assert.deepEqual(await progress(), [], 'tracking starts disabled');
    assert.deepEqual(await incidents(), []);

    await selectConnection(selected.id);
    await action('/alerts/rules?/saveOpenRouterAnomaly', { openrouterConnection: openRouterId });
    await action(rulesPath, { openAIConnectionId: openRouterId }, 400);
    await action(rulesPath, [['openAIConnectionId', other.id], ['openAIConnectionId', selected.id]], 400);
    assert.deepEqual(await providerSettings(), { openai_connection_id: selected.id, openrouter_connection_id: openRouterId, enabled: 0 });
    const selector = (await browser('/alerts/rules')).match(/<select\b[^>]*name="openAIConnectionId"[^>]*>[\s\S]*?<\/select>/)?.[0];
    assert.ok(selector?.includes(selected.id) && selector.includes(other.id));
    assert.ok(!selector.includes(openRouterId));

    // Tokyo is already on March 4, but the March 2 report still needs to settle in UTC.
    const early = '2026-03-03T15:00:00.000Z';
    await snapshot(early);
    assert.ok(!(await progress()).some(row => row.pending_day === anomalyDay));
    await runCron('2026-03-03T15:05:00.000Z');
    assert.deepEqual(await incidents(), []);

    const backfillAt = '2026-03-04T00:00:00.000Z';
    await setClock(backfillAt);
    await action('/connections/' + selected.id + '?/history', { from: anomalyDay, to: anomalyDay });
    await finished(selected.id, backfillAt, anomalyDay);
    assert.equal(await DB.prepare('SELECT status FROM connection_backfills WHERE connection_id=?').bind(selected.id).first('status'), 'completed');
    assert.equal((await receipt(selected.id, anomalyDay)).observedAt, backfillAt);
    assert.ok(!(await progress()).some(row => row.pending_day === anomalyDay), 'manual history does not queue an assessment');
    await runCron('2026-03-04T00:05:00.000Z');
    assert.deepEqual(await incidents(), []);

    await action('/alerts/channels?/save', { kind: 'slack', revision: '', endpoint: slack, enabled: 'on' });
    await action('/alerts/rules?/saveAnomaly', { notify: 'on' });
    const settledAt = '2026-03-04T12:00:00.000Z';
    await snapshot(settledAt);
    await snapshot(settledAt, other.id);
    assert.deepEqual(await receipt(selected.id, anomalyDay), { amount: spike, billed: null, currency: 'USD', observedAt: settledAt });
    assert.deepEqual(await receipt(other.id, anomalyDay), { amount: spike, billed: null, currency: 'USD', observedAt: settledAt });
    assert.deepEqual((await progress()).filter(row => row.pending_day).map(row => [row.connection_id, row.currency, row.pending_day]),
      [[selected.id, 'USD', anomalyDay]]);

    const upstreamReads = () => DB.prepare('SELECT count(*) AS total FROM fixture_cost_reads').first('total');
    const readsBeforeAssessment = await upstreamReads();
    // Represent an already queued Anthropic assessment on the same shared schedule.
    await DB.batch([
      insert.bind(anthropicId, 'anthropic', 'Synthetic Anthropic organization', setupAt, future),
      DB.prepare(`INSERT INTO cost_anomaly_progress
        (connection_id,metric_id,currency,pending_day,pending_generation,pending_token,pending_at)
        SELECT id,'anthropic.daily_cost','USD','2026-03-03',generation,?,? FROM connections WHERE id=?`)
        .bind(token(), settledAt, anthropicId)
    ]);
    const pendingCount = () => DB.prepare(`SELECT count(*) AS total FROM cost_anomaly_progress
      WHERE connection_id IN (?,?) AND pending_token IS NOT NULL`).bind(selected.id, anthropicId).first('total');
    assert.equal(await pendingCount(), 2);
    await runCron('2026-03-04T12:05:00.000Z');
    assert.equal(await pendingCount(), 1, 'the shared Cron processes one assessment per tick');
    if (!(await incidents()).length) await runCron('2026-03-04T12:10:00.000Z');
    const [incident, ...extra] = await incidents();
    assert.ok(incident, 'the settled organization report opens an incident');
    assert.deepEqual(extra, []);
    assert.deepEqual([incident.connection_id, incident.currency, incident.opened_day, incident.recovery_threshold],
      [selected.id, 'USD', anomalyDay, baseline]);
    const assessment = JSON.parse(incident.opening_assessment);
    assert.deepEqual([assessment.kind, assessment.observed, assessment.expected, assessment.delta, assessment.baseline.usableDays],
      ['spike', spike, baseline, delta, 7]);
    assert.deepEqual(await notices(), [{ incident: incident.id, state: 'pending', channel: 'slack' }]);

    const incidentPath = '/costs?incident=' + incident.id + '#cost-anomaly-' + incident.id;
    const row = (await browser(incidentPath)).match(new RegExp('<tr\\b[^>]*id="cost-anomaly-' + incident.id + '"[^>]*>[\\s\\S]*?</tr>'))?.[0];
    assert.ok(row, 'the Costs page shows the incident');
    const evidencePath = row.match(/href="(\/costs\/openai-review\?[^"]+)"/)?.[1]?.replaceAll('&amp;', '&');
    assert.ok(evidencePath, 'the incident links to OpenAI review');
    const evidenceUrl = new URL(evidencePath, base);
    assert.equal(evidenceUrl.searchParams.get('connectionId'), selected.id);
    assert.equal(evidenceUrl.searchParams.get('date'), anomalyDay);
    const evidence = await browser(evidencePath);
    assert.match(evidence, /data-openai-review-currency="USD" data-kind="spike" data-receipt="available"/);
    assert.ok(evidence.includes('data-amount="' + spike + '"'));
    assert.match(evidence, /Reported costs may include purchased capacity and adjustments/);

    await runCron('2026-03-04T12:15:00.000Z');
    assert.equal(await pendingCount(), 0);
    await runCron('2026-03-04T12:20:00.000Z');
    assert.equal(await upstreamReads(), readsBeforeAssessment, 'Cron assesses and delivers from saved evidence');
    assert.deepEqual(await notices(), [{ incident: incident.id, state: 'sent', channel: 'slack' }]);
    const [message, ...duplicates] = await deliveries();
    assert.deepEqual(duplicates, []);
    assert.ok(message.includes(spike));
    assert.ok(message.includes(base + incidentPath));
    assert.deepEqual((await incidents()).map(row => row.id), [incident.id]);

    const collectAndAssess = async date => {
      await snapshot(date + 'T12:00:00.000Z');
      await runCron(date + 'T12:05:00.000Z');
      const current = await incidents();
      assert.deepEqual(current.map(row => row.id), [incident.id]);
      return [current[0].healthy_days, current[0].resolved_day];
    };
    const issued = () => DB.prepare(`SELECT forecast_date AS date,captured_at AS capturedAt,observed_days AS days,
        training_observed_at AS trainingAt FROM utc_forecast_samples WHERE connection_id=? AND currency='USD'
        ORDER BY forecast_date`).bind(selected.id).all();
    assert.deepEqual((await issued()).results,[],'history and the first immature days have no issued predictions');
    assert.deepEqual(await collectAndAssess('2026-03-05'), [1, null]);
    const firstForecast = {date:'2026-03-05',capturedAt:'2026-03-05T12:00:00.000Z',days:3,trainingAt:'2026-03-05T12:00:00.000Z'};
    assert.deepEqual((await issued()).results,[firstForecast],'the routine completed Costs window issues a new forecast for the open day');
    await snapshot('2026-03-05T12:10:00.000Z');
    assert.deepEqual((await issued()).results,[firstForecast],'a later completed window keeps the first issued prediction');
    await runCron('2026-03-05T12:15:00.000Z');
    assert.equal((await incidents())[0].healthy_days, 1, 'the same charge day counts once');

    for (const date of ['2026-03-06', '2026-03-07', '2026-03-08']) {
      const [healthyDays, resolvedDay] = await collectAndAssess(date);
      assert.ok(healthyDays <= 1, 'a different currency, absence, or adjustment cannot advance USD recovery');
      assert.equal(resolvedDay, null);
    }
    assert.equal((await receipt(selected.id, '2026-03-04')).currency, 'EUR');
    assert.equal((await receipt(selected.id, '2026-03-05')).amount, '0');
    assert.equal(await DB.prepare('SELECT observed_at FROM openai_daily_cost_absences WHERE connection_id=? AND charge_day=?')
      .bind(selected.id, '2026-03-05').first('observed_at'), '2026-03-07T12:00:00.000Z');
    assert.equal((await receipt(selected.id, '2026-03-06')).amount, '-0.5');
    assert.deepEqual(await collectAndAssess('2026-03-09'), [1, null]);
    assert.deepEqual(await collectAndAssess('2026-03-10'), [2, '2026-03-08']);
    assert.equal((await deliveries()).length, 1);

    await selectConnection('');
    assert.deepEqual(await providerSettings(), { openai_connection_id: null, openrouter_connection_id: openRouterId, enabled: 1 });
    assert.deepEqual((await incidents()).map(row => row.id), [incident.id]);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
