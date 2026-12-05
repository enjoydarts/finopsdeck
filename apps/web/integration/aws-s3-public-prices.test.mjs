import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { digestToken } from '../../../packages/core/src/security.ts';

const initial = '2026-12-06T09:00:00.000Z';
const pricingPath = '/costs/aws-s3-prices';
const secret = () => randomBytes(32).toString('base64url');

test('AWS S3 public rates display through Costs and update only under the authorized bounded schedule', { timeout: 30_000 }, async () => {
  const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
  const config = JSON.parse(await readFile(built, 'utf8'));
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-s3-prices-'));
  const configPath = join(root, 'wrangler.json');
  const bundle = join(root, 'worker');
  await cp(dirname(built), bundle, { recursive: true });
  const entry = join(bundle, 'aws-price-fixture.mjs');
  await writeFile(entry, `
    import app from ${JSON.stringify('./' + basename(config.main))};
    const NativeDate = Date;
    let state;
    let db;
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [state.at])); }
      static now() { return state.at; }
    };
    globalThis.fetch = async (url, options) => {
      const headers = new Headers(options?.headers);
      if (url !== 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-1/index.json' ||
          options.method !== 'GET' || options.redirect !== 'manual' || headers.has('authorization') || headers.has('cookie')) {
        throw new Error('Unexpected upstream request');
      }
      const etag = headers.get('if-none-match');
      await db.prepare('INSERT INTO fixture_calls(etag) VALUES (?)').bind(etag).run();
      if (state.mode === 'failure') return new Response(null, { status: 503 });
      if (state.mode === 'same') {
        if (etag !== '"fixture-v1"') throw new Error('Missing conditional request');
        return new Response(null, { status: 304 });
      }
      const next = state.mode === 'changed';
      const storage = 'STORAGEEXAMPLE00';
      const requests = 'REQUESTEXAMPLE00';
      const offerTermCode = 'ABCDEFGHIJ';
      const attrs = { regionCode: 'us-east-1', servicecode: 'AmazonS3', locationType: 'AWS Region' };
      const price = (sku, unit, USD) => {
        const termId = sku + '.' + offerTermCode;
        const rateCode = termId + '.0000000001';
        return { [termId]: { sku, offerTermCode, effectiveDate: '2026-11-01T00:00:00Z', termAttributes: {}, priceDimensions: {
          [rateCode]: { rateCode, unit, pricePerUnit: { USD }, beginRange: '0', endRange: 'Inf', appliesTo: [] }
        } } };
      };
      return Response.json({
        formatVersion: 'v1.0', offerCode: 'AmazonS3', version: next ? '20261206210000' : '20261129213300',
        publicationDate: next ? '2026-12-06T21:00:00Z' : '2026-11-29T21:33:00Z',
        products: {
          [storage]: { sku: storage, productFamily: 'Storage', attributes: {
            ...attrs, usagetype: 'TimedStorage-ByteHrs', storageClass: 'General Purpose', volumeType: 'Standard' } },
          [requests]: { sku: requests, productFamily: 'API Request', attributes: {
            ...attrs, usagetype: 'Requests-Tier2', group: 'S3-API-Tier2' } }
        },
        terms: { OnDemand: { [storage]: price(storage, 'GB-Mo', next ? '0.024' : '0.023'),
          [requests]: price(requests, 'Requests', '0.0000004') } }
      }, { headers: { etag: next ? '"fixture-v2"' : '"fixture-v1"', 'content-type': 'application/octet-stream' } });
    };
    async function initialize(env) {
      db = env.DB;
      state = await env.DB.prepare('SELECT at, mode FROM fixture_state').first();
    }
    export default {
      async fetch(request, env, ctx) { await initialize(env); return app.fetch(request, env, ctx); },
      async scheduled(event, env, ctx) { await initialize(env); return app.scheduled(event, env, ctx); }
    };
  `);
  config.main = entry;
  await writeFile(configPath, JSON.stringify(config));
  const setupToken = secret();
  const server = createTestHarness({ root, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: secret() } }] });
  try {
    const base = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const { DB } = await worker.getEnv();
    const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_state(at INTEGER NOT NULL, mode TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_calls(id INTEGER PRIMARY KEY, etag TEXT)'),
      DB.prepare('INSERT INTO fixture_state VALUES (?, ?)').bind(Date.parse(initial), 'initial')
    ]);
    const setup = await server.fetch(base + '/setup', { method: 'POST', redirect: 'manual', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: secret(), locale: 'ja', timeZone: 'Asia/Tokyo', displayCurrency: 'JPY' }) });
    assert.equal(setup.status, 303);
    const owner = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    const sessionName = owner.split('=', 1)[0];
    const viewerToken = secret();
    const viewer = sessionName + '=' + viewerToken;
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members(id, role, status, locale, time_zone, display_currency, created_at)
        VALUES ('fixture-viewer', 'viewer', 'active', 'en', 'UTC', 'EUR', ?)`).bind(initial),
      DB.prepare(`INSERT INTO workspace_member_sessions(token_hash, member_id, expires_at)
        VALUES (?, 'fixture-viewer', ?)`).bind(await digestToken(viewerToken), Date.parse(initial) + 3 * 86_400_000)
    ]);
    const fetchPage = (path = pricingPath, cookie = owner) => server.fetch(base + path, { headers: { cookie, accept: 'text/html' }, redirect: 'manual' });
    const post = (name, fields = {}, cookie = owner, origin = base) => server.fetch(base + pricingPath + '?/' + name, {
      method: 'POST', headers: { cookie, origin, accept: 'text/html' }, body: new URLSearchParams(fields), redirect: 'manual'
    });
    const setState = (at, mode) => DB.prepare('UPDATE fixture_state SET at = ?, mode = ?').bind(Date.parse(at), mode).run();
    const calls = () => DB.prepare('SELECT COUNT(*) AS n FROM fixture_calls').first('n');
    const schedule = async (at, mode) => {
      await setState(at, mode);
      assert.equal((await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: new Date(at) })).outcome, 'ok');
    };

    assert.equal((await fetchPage(pricingPath, '')).status, 303);
    assert.match(await (await fetchPage('/costs')).text(), /href="\/costs\/aws-s3-prices"/);
    assert.match(await (await fetchPage()).text(), /data-aws-s3-price-empty/);
    assert.equal((await post('refresh', {}, viewer)).status, 403);
    assert.equal((await post('monitor', { mode: 'enable' }, viewer)).status, 403);
    assert.equal((await post('refresh', {}, owner, 'https://other.example')).status, 403);
    assert.equal(await calls(), 0);
    const first = await post('refresh');
    assert.equal(first.status, 200);
    const firstHtml = await first.text();
    assert.match(firstHtml, /data-aws-s3-rate="storage" data-amount="0\.023"/);
    assert.match(firstHtml, /data-aws-s3-rate="tier2_requests" data-amount="0\.0000004"/);
    assert.match(firstHtml, /data-aws-s3-monitor="off"/);
    const view = await fetchPage(pricingPath, viewer);
    assert.equal(view.status, 200);
    assert.doesNotMatch(await view.text(), /action="\?\/refresh"|action="\?\/monitor"/);
    assert.equal((await post('refresh')).status, 429);
    await schedule('2026-12-06T10:00:00.000Z', 'same');
    assert.equal(await calls(), 1);

    assert.match(await (await post('monitor', { mode: 'enable' })).text(), /data-aws-s3-monitor="on"/);
    await schedule('2026-12-06T10:05:00.000Z', 'same');
    assert.equal(await calls(), 2);
    assert.equal(await DB.prepare('SELECT etag FROM fixture_calls WHERE id=2').first('etag'), '"fixture-v1"');
    await schedule('2026-12-07T10:00:00.000Z', 'changed');
    assert.equal(await calls(), 2);
    await schedule('2026-12-07T10:05:00.000Z', 'changed');
    assert.equal(await calls(), 3);
    const changed = await (await fetchPage()).text();
    assert.match(changed, /data-prior="0\.023"[\s\S]*data-current="0\.024"/);
    await schedule('2026-12-08T10:05:00.000Z', 'failure');
    assert.equal(await calls(), 4);
    assert.match(await (await fetchPage()).text(), /data-aws-s3-rate="storage" data-amount="0\.024"/);
    assert.equal(await DB.prepare('SELECT refresh_error FROM aws_s3_catalog_prices WHERE id=1').first('refresh_error'), 1);
    assert.match(await (await post('monitor', { mode: 'disable' })).text(), /data-aws-s3-monitor="off"/);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
