import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { digestToken } from '../../../packages/core/src/security.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const imports = '/costs/imports/vercel';
const scope = 'team_test_account';
const filename = 'vercel-usage.json';
const context = 'Synthetic Café Vercel';
const grossCost = 5.250000000000001;
const period = { from: '2026-10-30T07:00:00.000Z', to: '2026-11-03T08:00:00.000Z' };
const costUnit = 'managed_infrastructure_units';
const token = () => randomBytes(32).toString('base64url');

// Matches the JSON emitted by vercel billing usage --json --group-by project.
// https://github.com/vercel/vercel/blob/main/packages/cli/src/commands/usage/output-json.ts
const services = [
  { name: 'Function Duration', product: 'functionDuration', quantity: 47, unit: 'GB-hours',
    cost: grossCost, included: false, category: 'usage' },
  { name: 'Included Requests', product: 'edgeRequests', quantity: 0, unit: 'requests',
    cost: 0, included: true, category: 'usage' }
];
const totals = { cost: grossCost };
const report = {
  period, context, costUnit,
  groupBy: { dimension: 'project', data: [{ name: 'fixture-project', services, totals }] },
  services, totals
};
const original = JSON.stringify(report, null, 2) + '\n';

function upload(content = original) {
  const form = new FormData();
  form.set('scope', scope);
  form.set('source', new File([content], filename, { type: 'application/json' }));
  return form;
}

test('Vercel CLI usage is archived with exact gross costs, role controls and durable undo', { timeout: 90_000 }, async () => {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-vercel-usage-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  await cp(dirname(built), bundle, {
    recursive: true, filter: path => !basename(path).startsWith('.dev.vars')
  });
  config.main = join(bundle, basename(config.main));
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const setupToken = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({
    root,
    workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: token() } }]
  });

  try {
    const base = (await server.listen()).url.origin;
    const { DB } = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const request = (path, init) => server.fetch(new URL(path, base).href, { redirect: 'manual', ...init });
    const setup = await request('/setup', {
      method: 'POST', headers: { origin: base, accept: 'text/html' },
      body: new URLSearchParams({ setupToken, password: token(), locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' })
    });
    assert.equal(setup.status, 303);
    assert.ok(setup.headers.getSetCookie().some(line => line.startsWith('finopsdeck_session=')));
    const adminToken = token();
    const cookie = 'finopsdeck_session=' + adminToken;
    const viewerToken = token();
    const viewer = { cookie: 'finopsdeck_session=' + viewerToken };
    const [adminHash, viewerHash] = await Promise.all([digestToken(adminToken), digestToken(viewerToken)]);
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members (id,role,status,locale,time_zone,display_currency,created_at)
        VALUES ('fixture-admin','admin','active','en','UTC','USD',?1),
          ('fixture-viewer','viewer','active','en','UTC','USD',?1)`).bind(new Date().toISOString()),
      DB.prepare(`INSERT INTO workspace_member_sessions (token_hash,member_id,expires_at)
        VALUES (?1,'fixture-admin',?3),(?2,'fixture-viewer',?3)`).bind(adminHash, viewerHash, Date.now() + 60 * 60_000)
    ]);
    const get = (path, overrides) => request(path, { headers: { cookie, accept: 'text/html', ...overrides } });
    const post = async (action, body, overrides) => {
      const headers = { origin: base, cookie, accept: 'text/html', ...overrides };
      if (body instanceof FormData) {
        const encoded = new Response(body);
        headers['content-type'] = encoded.headers.get('content-type');
        body = await encoded.arrayBuffer();
      } else {
        body = new URLSearchParams(body);
      }
      return request(imports + '?/' + action, { method: 'POST', headers, body });
    };
    const batchCount = () => DB.prepare('SELECT COUNT(*) AS n FROM vercel_usage_batches').first('n');
    const readBatch = id => DB.prepare(`SELECT scope_id,period_start,period_end,cost_unit,gross_cost,undone_at
      FROM vercel_usage_batches WHERE id=?`).bind(id).first();
    const batchId = response => {
      assert.equal(response.status, 303);
      const destination = new URL(response.headers.get('location'), base);
      assert.equal(destination.pathname, imports);
      const id = destination.searchParams.get('batch');
      assert.ok(id, 'confirmation redirects to the saved import batch');
      return id;
    };

    assert.equal((await get(imports, { cookie: '' })).status, 303);
    assert.equal((await get(imports)).status, 200);
    assert.equal((await post('preview', upload(), { cookie: '' })).status, 303);
    assert.equal((await post('preview', upload(), { origin: 'https://other.example' })).status, 403);
    assert.equal((await post('preview', upload(), viewer)).status, 403);

    const preview = await post('preview', upload());
    assert.equal(preview.status, 200);
    const html = await preview.text();
    assert.match(html, /5\.250000000000001\s+MIU\b/);
    const zeroRow = html.match(/<tr\b[^>]*>(?:(?!<\/tr>)[\s\S])*?Included Requests(?:(?!<\/tr>)[\s\S])*?<\/tr>/)?.[0];
    assert.ok(zeroRow, 'the preview includes the service with explicit zero usage');
    assert.match(zeroRow, />\s*0\s+requests\s*</);
    assert.match(zeroRow, />\s*0\s+MIU\s*</);
    const confirmation = html.match(/name="preview"\s+value="([^"]+)"/)?.[1];
    assert.ok(confirmation, 'the preview contains a confirmation token');
    assert.equal((await post('confirm', { preview: confirmation }, viewer)).status, 403);
    assert.equal((await post('confirm', { preview: confirmation }, { origin: 'https://other.example' })).status, 403);
    assert.equal(await batchCount(), 0);

    const submit = () => post('confirm', { preview: confirmation });
    const first = batchId(await submit());
    assert.equal(batchId(await submit()), first);
    assert.equal(await batchCount(), 1);
    assert.deepEqual(await readBatch(first), {
      scope_id: scope, period_start: period.from, period_end: period.to,
      cost_unit: costUnit, gross_cost: '5.250000000000001', undone_at: null
    });
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM cost_records').first('n'), 0);
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM observations').first('n'), 0);
    const viewerHistory = await get(imports + '?' + new URLSearchParams({ batch: first, view: 'group' }), viewer);
    assert.equal(viewerHistory.status, 200);
    const history = await viewerHistory.text();
    assert.match(history, /Synthetic Café Vercel/);
    assert.match(history, /fixture-project/);

    const download = imports + '/' + first + '/export';
    assert.equal((await get(download, { cookie: '' })).status, 303);
    assert.equal((await get(download, viewer)).status, 403);
    const source = await get(download);
    assert.equal(source.status, 200);
    assert.match(source.headers.get('content-type'), /^application\/json\b/);
    assert.match(source.headers.get('content-disposition'), /^attachment\b/);
    assert.equal(source.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await source.arrayBuffer()), Buffer.from(original));
    const reserialized = JSON.stringify(report);
    assert.equal((await post('preview', upload(original))).status, 409);
    assert.equal((await post('preview', upload(reserialized))).status, 409);

    assert.equal((await post('undo', { batchId: first }, viewer)).status, 403);
    assert.equal((await post('undo', { batchId: first }, { origin: 'https://other.example' })).status, 403);
    assert.equal((await post('undo', { batchId: first })).status, 303);
    assert.ok((await readBatch(first)).undone_at);
    assert.deepEqual(await DB.prepare('SELECT source,report FROM vercel_usage_batches WHERE id=?').bind(first).first(),
      { source: null, report: null });
    assert.equal((await get(download)).status, 404);
    assert.equal((await submit()).status, 409);
    assert.equal((await post('preview', upload(reserialized))).status, 409);
    assert.equal(await batchCount(), 1);
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM vercel_usage_batches WHERE undone_at IS NULL').first('n'), 0);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
