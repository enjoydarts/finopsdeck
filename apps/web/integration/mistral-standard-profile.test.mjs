import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { decryptCredentials } from '../../../packages/core/src/security.ts';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const apiKey = 'fixture-standard-key-private';
const restrictedKey = apiKey + '-restricted';
const privateFields = /fixture-standard-key-private|private-file-name|private-job-output|private-file-id|private-job-id/;

function fixtureWorker(entry) {
  return `
    import worker from ${JSON.stringify('./' + basename(entry))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const database = new AsyncLocalStorage();
    const withDatabase = method => (event, env, ctx) => database.run(env.DB, () => worker[method](event, env, ctx));
    export default { ...worker, fetch: withDatabase('fetch'), queue: withDatabase('queue') };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      await database.getStore().prepare('INSERT INTO fixture_requests VALUES (?)').bind(url.pathname).run();
      const bearer = request.headers.get('authorization');
      const restricted = bearer === ${JSON.stringify('Bearer ' + restrictedKey)};
      if (url.origin !== 'https://api.mistral.ai' || request.method !== 'GET' || request.redirect !== 'manual' ||
          (!restricted && bearer !== ${JSON.stringify('Bearer ' + apiKey)}) || request.headers.has('x-api-key') ||
          url.searchParams.get('page') !== '0' || url.searchParams.get('page_size') !== '100') {
        throw new Error('Unexpected Mistral request');
      }
      if (url.pathname === '/v1/files' && url.searchParams.get('include_total') === 'true') {
        if (restricted) return new Response(null,{status:402});
        return Response.json({ object:'list', total:1, data:[{ id:'private-file-id', filename:'private-file-name', bytes:59 }] });
      }
      if (url.pathname === '/v1/batch/jobs' && url.searchParams.get('created_by_me') === 'false' &&
          url.searchParams.get('order_by') === '-created') {
        if (restricted) return new Response(null,{status:402});
        return Response.json({ object:'list', total:1, data:[{ id:'private-job-id', status:'SUCCESS', total_requests:6,
          completed_requests:6, succeeded_requests:5, failed_requests:1, outputs:[{ contents:'private-job-output' }] }] });
      }
      throw new Error('Unexpected Mistral path or query');
    };
  `;
}

test('Mistral standard profile persists scoped inventory through the wizard and queue and rejects dated imports', { timeout: 60_000 }, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-mistral-standard-'));
  const bundle = join(root, 'worker');
  await cp(dirname(built), bundle, { recursive:true, filter:path => !basename(path).startsWith('.dev.vars') });
  const fixture = join(bundle, 'mistral-fixture.mjs');
  await writeFile(fixture, fixtureWorker(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const configPath = join(root, 'wrangler.json');
  await writeFile(configPath, JSON.stringify(config));
  const setupToken = token();
  const encryptionKey = token();
  const server = createTestHarness({root, workers:[{configPath, secrets:{SETUP_TOKEN:setupToken, DATA_ENCRYPTION_KEY_V1:encryptionKey}}]});

  try {
    const base = (await server.listen()).url.origin;
    const { DB } = await server.getWorker().getEnv();
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.prepare('CREATE TABLE fixture_requests (path TEXT NOT NULL)').run();
    const request = (path, init) => server.fetch(new URL(path, base).href, {redirect:'manual', ...init});
    const headers = {origin:base, accept:'text/html'};
    const post = (path, body) => request(path, {method:'POST', headers, body:new URLSearchParams(body)});
    const setup = await post('/setup', {setupToken, password:token(), locale:'en', timeZone:'UTC', displayCurrency:'USD'});
    assert.equal(setup.status, 303);
    headers.cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(headers.cookie, /finopsdeck_session=/);
    const html = async path => {
      const response = await request(path, {headers});
      assert.equal(response.status, 200);
      return response.text();
    };
    const wizard = '/connections/new/mistral';
    const enterprise = await html(wizard);
    assert.match(enterprise, /action="\?\/connect"/);
    assert.doesNotMatch(enterprise, /<input[^>]+name="mistralScope"/);
    assert.match(enterprise, /href="\?scope=standard"/);
    const standard = await html(wizard + '?scope=standard');
    const action = standard.match(/action="(\?\/connect(?:&amp;|&)scope=standard)"/)?.[1];
    const marker = standard.match(/<input[^>]+name="mistralScope" value="(standard)"/)?.[1];
    assert.ok(action && marker);
    assert.match(standard, /<input[^>]+type="password"[^>]+name="apiKey"/);
    const submit = scopes => {
      const body = new URLSearchParams({label:'Standard inventory', apiKey});
      for (const scope of scopes) body.append('mistralScope', scope);
      return post(wizard + action.replace('&amp;', '&'), body);
    };
    for (const scopes of [['enterprise'], [marker, marker]]) {
      const rejected = await submit(scopes);
      assert.equal(rejected.status, 400);
      assert.doesNotMatch(await rejected.text(), privateFields);
    }
    assert.equal(await DB.prepare("SELECT COUNT(*) FROM connections WHERE provider_id='mistral'").first('COUNT(*)'), 0);
    assert.equal(await DB.prepare('SELECT COUNT(*) FROM fixture_requests').first('COUNT(*)'), 0);
    const created = await submit([marker]);
    assert.equal(created.status, 200);
    assert.doesNotMatch(await created.text(), privateFields);

    let connection;
    for (let attempt = 0; attempt < 60; attempt++) {
      connection = await DB.prepare("SELECT * FROM connections WHERE provider_id='mistral'").first();
      if (connection && connection.status !== 'pending') break;
      await delay(100);
    }
    assert.equal(connection?.status, 'connected', connection?.last_error);
    const rows = async (sql, ...params) => (await DB.prepare(sql).bind(...params).all()).results;
    assert.deepEqual(JSON.parse(connection.collection_sources).map(({id,status}) => [id,status]).sort(), [
      ['mistral-standard-batches','available'], ['mistral-standard-files','available']
    ]);
    const expected = [
      ['standard_batch_completed_requests','standard/batches','6'],
      ['standard_batch_failed_requests','standard/batches','1'],
      ['standard_batch_jobs_by_status','standard/batches/status/success','1'],
      ['standard_batch_succeeded_requests','standard/batches','5'],
      ['standard_batch_total_requests','standard/batches','6'],
      ['standard_visible_batch_jobs','standard/batches','1'],
      ['standard_visible_file_bytes','standard/files','59'],
      ['standard_visible_files','standard/files','1']
    ];
    for (const table of ['metric_current','observations']) {
      const observations = await rows('SELECT * FROM ' + table + ' WHERE connection_id=? ORDER BY metric_id', connection.id);
      assert.deepEqual(observations.map(row => [row.metric_id,row.resource_id,row.value]), expected.map(([id,...values]) => ['mistral.' + id,...values]));
      assert.ok(observations.every(row => row.kind === 'gauge' && row.coverage === 'resource' && row.source === 'api' &&
        row.currency === '' && row.period_start === null && row.period_end === null));
      assert.doesNotMatch(JSON.stringify(observations), privateFields);
    }
    const stored = await DB.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').bind(connection.id).first('encrypted');
    assert.doesNotMatch(stored, privateFields);
    assert.deepEqual(await decryptCredentials(encryptionKey,connection.id,stored), {apiKey,mistralScope:'standard'});
    assert.deepEqual(await rows('SELECT billing_account_key FROM cost_records WHERE connection_id=?', connection.id), []);
    assert.doesNotMatch(JSON.stringify([connection,await rows('SELECT * FROM collection_resources WHERE connection_id=?',connection.id)]), privateFields);
    const detail = '/connections/' + connection.id;
    const overview = await html(detail);
    assert.doesNotMatch(overview, /action="\?\/history"/);
    assert.doesNotMatch(overview, privateFields);
    const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0,10);
    const backfill = await post(detail + '?/history', {from:day,to:day});
    assert.equal(backfill.status, 400);
    assert.deepEqual(await rows('SELECT status FROM connection_backfills WHERE connection_id=?',connection.id), []);
    assert.deepEqual(await rows('SELECT path FROM fixture_requests ORDER BY path'), [{path:'/v1/batch/jobs'},{path:'/v1/files'}]);

    const denied = await post(wizard + action.replace('&amp;', '&'),
      {label:'Restricted inventory',apiKey:restrictedKey,mistralScope:marker});
    assert.equal(denied.status,200);
    let restricted;
    for (let attempt = 0; attempt < 60; attempt++) {
      restricted = await DB.prepare("SELECT * FROM connections WHERE label='Restricted inventory'").first();
      if (restricted && restricted.status !== 'pending') break;
      await delay(100);
    }
    assert.equal(restricted?.last_error,'plan_required');
    assert.equal(restricted?.retry_count,0);
    assert.deepEqual(await rows('SELECT metric_id FROM metric_current WHERE connection_id=?',restricted.id),[]);
    const review = await DB.prepare('SELECT report FROM connection_capabilities WHERE connection_id=?')
      .bind(restricted.id).first('report');
    assert.equal(JSON.parse(review).resources,'plan_required');
  } finally {
    await server.close();
    await rm(root, {recursive:true,force:true});
  }
});
