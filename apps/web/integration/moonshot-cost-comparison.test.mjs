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

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const beforeRelease = '2026-03-02T22:59:59.999Z';
const release = '2026-03-02T23:00:00.000Z';
const next = '2026-03-02';
const connectionId = '0b000000-0000-4000-8000-000000000001';
const otherId = '0b000000-0000-4000-8000-000000000002';
const projectId = '0b000000-0000-4000-8000-000000000003';
const projectNextId = '0b000000-0000-4000-8000-000000000004';
const sourceRef = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./' + basename(entrypoint))};
    import { AsyncLocalStorage } from 'node:async_hooks';

    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.state.at_ms ?? ActualDate.now(); }
    };
    const clocked = name => async (event, env, ctx) => {
      const state = await env.DB.prepare('SELECT at_ms, latest_amount, organization FROM fixture_state').first();
      return context.run({env, state}, () => worker[name](event, env, ctx));
    };
    export default {...worker, fetch:clocked('fetch'), queue:clocked('queue')};

    const windows = new Map([
      ['2026-02-01T16:00:00.000Z', ['2026-02-01', '2026-01-31T16:00:00.000Z', 100005]],
      ['2026-02-02T16:00:00.000Z', ['2026-02-02', '2026-02-01T16:00:00.000Z', 250001]],
      ['2026-02-28T16:00:00.000Z', ['2026-02-28', '2026-02-27T16:00:00.000Z', 125001]],
      ['2026-03-01T16:00:00.000Z', ['2026-03-01', '2026-02-28T16:00:00.000Z', 0]],
      ['2026-03-02T16:00:00.000Z', ['2026-03-02', '2026-03-01T16:00:00.000Z', 625005]]
    ]);
    const root = '/v1/admin/organizations';
    const envelope = data => Response.json({data, has_more:false, next:null});
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const {env, state} = context.getStore();
      await env.DB.prepare('INSERT INTO fixture_reads VALUES (?, ?, ?)').bind(url.origin, url.pathname, url.search).run();
      if (!['https://api.moonshot.cn', 'https://api.moonshot.ai'].includes(url.origin) ||
          request.method !== 'GET' || request.redirect !== 'manual' ||
          request.headers.get('authorization') !== 'Bearer ' + env.FIXTURE_MOONSHOT_ADMIN_KEY) {
        throw new Error('Unexpected outbound request in Moonshot fixture');
      }
      if (url.pathname === root && !url.search) {
        return Response.json({id:state.organization, group_id:'tier-4', auth_type:'enterprise', name:'Synthetic organization', creator_uid:'fixture'});
      }
      const period = windows.get(new Date(Number(url.searchParams.get('end'))).toISOString());
      const [date, start, amount] = period ?? [];
      if (!date || url.searchParams.get('start') !== String(Date.parse(start))) {
        throw new Error('Unexpected Moonshot reporting window');
      }
      const search = new URLSearchParams({start:url.searchParams.get('start'), end:url.searchParams.get('end')});
      if (url.pathname === root + '/usage/completions') search.set('granularity', '1d');
      search.set('limit', url.pathname === root + '/billings/daily_bills' ? '2' : '1000');
      if (url.searchParams.size !== search.size || [...search].some(([key, value]) => url.searchParams.get(key) !== value)) {
        throw new Error('Unexpected Moonshot request parameters');
      }
      switch (url.pathname.slice(root.length)) {
        case '/billings/daily_bills': {
          const total = date === '2026-03-02' ? state.latest_amount : amount;
          if (total === null) return envelope([]);
          const recharge = total > 0 ? 5 : 0;
          return envelope([{date, total_fee:total, recharge_fee:recharge, voucher_fee:total-recharge, model_details:[]}]);
        }
        case '/billings/product_bills':
          return envelope([{product:'kimi-k2/standard', product_type:'model', business_type:'inference',
            total_fee: 790005, recharge_fee:5, voucher_fee:790000}]);
        case '/usage/completions':
          return envelope([]);
        default:
          throw new Error('Unexpected Moonshot Admin API route');
      }
    };
  `;
}

function assertTotals(report, currency, current, previous, delta) {
  assert.equal(report.state, 'ready');
  assert.deepEqual(report.comparisons.map(row => [row.currency, row.current, row.previous, row.delta]),
    [[currency, current, previous, delta]]);
}

test('Moonshot Admin API imports drive Shanghai-day comparisons across Costs, Overview, REST and MCP', {timeout:60_000}, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-moonshot-compare-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await cp(dirname(built), bundle, {recursive:true});
  await writeFile(fixture, workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  const apiKey = 'sk-admin-' + token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({root, workers:[{configPath, secrets:{
    SETUP_TOKEN:setupToken, DATA_ENCRYPTION_KEY_V1:encryptionKey, FIXTURE_MOONSHOT_ADMIN_KEY:apiKey
  }}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_state (at_ms INTEGER NOT NULL, latest_amount INTEGER, organization TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_reads (origin TEXT NOT NULL, path TEXT NOT NULL, query TEXT NOT NULL)'),
      DB.prepare('INSERT INTO fixture_state VALUES (?, 625005, ?)').bind(Date.parse(beforeRelease), 'test-org'),
      DB.prepare('INSERT INTO fx_ecb_refresh (id, next_at) VALUES (1, ?)').bind(Date.parse('2026-03-04T00:00:00Z')),
      DB.prepare(`INSERT INTO fx_rates VALUES
        ('CNY','USD','2026-02-28','0.1','Synthetic stored rate'),
        ('CNY','USD','2026-03-02','0.2','Synthetic stored rate')`)
    ]);

    const request = (path, options) => server.fetch(new URL(path, base).href, {redirect:'manual', ...options});
    const setup = await request('/setup', {method:'POST', headers:{origin:base, accept:'text/html'},
      body:new URLSearchParams({setupToken, password:token(), locale:'en', timeZone:'UTC', displayCurrency:'USD'})});
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const browser = async path => {
      const response = await request(path, {headers:{cookie, accept:'text/html'}});
      assert.equal(response.status, 200, path);
      return response.text();
    };
    const action = async (path, fields, status = 200) => {
      const response = await request(path, {method:'POST', headers:{
        origin:base, cookie, accept:'application/json', 'x-sveltekit-action':'true'
      }, body:new URLSearchParams(fields)});
      assert.equal(response.status, status, path);
      const result = await response.json();
      assert.equal(result.type, status === 200 ? 'success' : 'failure', path);
      return result;
    };
    const created = await action('/settings?/createToken', {label:'Moonshot Worker integration', days:'1'});
    const values = JSON.parse(created.data);
    const bearer = {authorization:'Bearer ' + values[values[0].token]};
    const seedConnection = async (id, label, region) => DB.batch([
      DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
        VALUES (?,'moonshot',?,'connected',?,?)`).bind(id, label, beforeRelease, Date.parse('2026-03-04T00:00:00Z')),
      DB.prepare('INSERT INTO credentials (connection_id, encrypted) VALUES (?, ?)')
        .bind(id, await encryptCredentials(encryptionKey, id, {apiKey, region}))
    ]);
    await seedConnection(connectionId, 'Synthetic Kimi billing account', 'china');
    await DB.prepare(`INSERT INTO project_allocation_history
      (connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
      VALUES (?1,?2,'Team at charge cutoff',10000,'2026-03-02T00:00:00.000Z','2026-03-02T17:00:00.000Z'),
             (?1,?3,'Team after charge cutoff',10000,'2026-03-02T17:00:00.000Z',NULL)`)
      .bind(connectionId, projectId, projectNextId).run();

    const importDay = async (date, id = connectionId) => {
      await action('/connections/' + id + '?/history', {from:date, to:date});
      const progress = DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(id);
      let latest;
      for (let attempt = 0; attempt < 60; attempt++) {
        latest = await progress.first();
        if (latest?.status !== 'pending') break;
        await delay(100);
      }
      assert.deepEqual(latest, {status:'completed', last_error:null}, date);
      const row = await DB.prepare('SELECT lease_token FROM connections WHERE id=?').bind(id).first();
      assert.equal(row.lease_token, null, date);
    };
    const setClock = value => DB.prepare('UPDATE fixture_state SET at_ms=?').bind(Date.parse(value)).run();
    const revision = (value, organization = 'test-org') => DB.prepare(
      'UPDATE fixture_state SET at_ms=at_ms+60000,latest_amount=?,organization=?').bind(value, organization).run();
    const collectionState = async () => {
      const [reads, budget, records] = await DB.batch([
        DB.prepare('SELECT count(*) AS count FROM fixture_reads'),
        DB.prepare('SELECT sum(reserved_operations) AS reserved FROM queue_budget'),
        DB.prepare('SELECT count(*) AS count FROM cost_records')
      ]);
      return {reads:reads.results[0].count, reserved:budget.results[0].reserved, records:records.results[0].count};
    };
    const args = {provider:'moonshot', period:'day', connectionId};
    const api = '/api/v1/cost-changes?';
    const query = new URLSearchParams(args);
    const rest = async (selection = args) => {
      const response = await request(api + new URLSearchParams(selection), {headers:bearer});
      if (response.status !== 200) assert.equal(response.status, 200, await response.text());
      return (await response.json()).data;
    };
    const mcpRequest = (selection = args, authorization = bearer) => request('/mcp', {method:'POST',
      headers:{...authorization, 'content-type':'application/json', accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'get_cost_changes', arguments:selection}})
    });
    const mcp = async (selection = args) => {
      const response = await mcpRequest(selection);
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.ok(payload.result?.structuredContent?.data, JSON.stringify(payload));
      return payload.result.structuredContent.data;
    };

    for (const date of ['2026-02-01', '2026-02-02', '2026-02-28', '2026-03-01']) await importDay(date);
    const beforeState = await collectionState();
    assert.equal(beforeState.reads, 16);
    const early = await action('/connections/' + connectionId + '?/history', {from:next, to:next}, 400);
    assert.equal(early.status, 400);
    assert.equal((await request(api + query)).status, 401);
    assert.equal((await mcpRequest(args, {})).status, 401);
    const before = await rest();
    assert.equal(before.reportingTimeZone, 'Asia/Shanghai');
    assert.deepEqual(before.windows, {
      current:{start:'2026-03-01', end:'2026-03-02'},
      previous:{start:'2026-02-28', end:'2026-03-01'}
    });
    assertTotals(before, 'CNY', '0', '1.25001', '-1.25001');
    assert.deepEqual(await mcp(), before);
    assert.deepEqual(await collectionState(), beforeState);

    await setClock(release);
    await importDay(next);
    const evidence = await DB.prepare(`SELECT reported_date, charge_period_start, charge_period_end, reported_cost, billing_currency,
      source_ref, mapping_version FROM cost_records WHERE connection_id=? AND reported_date=?`).bind(connectionId, next).first();
    assert.deepEqual(evidence, {
      reported_date:'2026-03-02', charge_period_start:'2026-03-01T16:00:00.000Z', charge_period_end:'2026-03-02T16:00:00.000Z',
      reported_cost:'6.25005', billing_currency:'CNY', source_ref:sourceRef, mapping_version:'moonshot/1'
    });
    const atReleaseState = await collectionState();
    const ready = await rest();
    assert.equal(ready.reportingTimeZone, 'Asia/Shanghai');
    assert.deepEqual(ready.windows, {
      current:{start:'2026-03-02', end:'2026-03-03'},
      previous:{start:'2026-03-01', end:'2026-03-02'}
    });
    assertTotals(ready, 'CNY', '6.25005', '0', '6.25005');
    assert.deepEqual(ready.comparisons[0].projects, {
      items:[{id:projectId, label:'Team at charge cutoff', current:'6.25005', previous:'0', delta:'6.25005'}],
      residual:{current:'0', previous:'0', delta:'0'}
    });
    assert.deepEqual(await mcp(), ready);

    const converted = {...args, displayCurrency:'USD'};
    await DB.prepare('UPDATE fx_ecb_refresh SET next_at=0 WHERE id=1').run();
    const fx = await rest(converted);
    assert.deepEqual(fx.comparisons, ready.comparisons);
    assert.deepEqual(fx.fx, {currency:'USD', state:'ready', comparisons:[{
      currency:'CNY', state:'ready', current:'1.25001', previous:'0', delta:'1.25001', constantRateDelta:'0.625005',
      fxEffect:'0.625005', referenceDate:'2026-03-01', rates:[
        {date:'2026-03-01', rateDate:'2026-02-28', rate:'0.1', source:'Synthetic stored rate'},
        {date:'2026-03-02', rateDate:'2026-03-02', rate:'0.2', source:'Synthetic stored rate'}
      ]
    }]});
    assert.deepEqual(await mcp(converted), fx);
    assert.equal((await DB.prepare('SELECT next_at FROM fx_ecb_refresh WHERE id=1').first()).next_at, 0);
    assert.deepEqual(await collectionState(), atReleaseState);
    await DB.prepare('UPDATE fx_ecb_refresh SET next_at=? WHERE id=1').bind(Date.parse('2026-03-04T00:00:00Z')).run();

    const monthly = {...args, period:'monthToDate'};
    const month = await rest(monthly);
    assertTotals(month, 'CNY', '6.25005', '3.50006', '2.74999');
    assert.deepEqual(month.windows, {
      current:{start:'2026-03-01', end:'2026-03-03'},
      previous:{start:'2026-02-01', end:'2026-02-03'}
    });
    assert.deepEqual(await mcp(monthly), month);
    const changes = await browser('/costs/changes?' + query);
    const periods = changes.match(/<section[^>]+aria-labelledby="cost-change-periods"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(periods, /Synthetic Kimi billing account/);
    assert.match(periods, /datetime="2026-03-02"/);
    assert.match(periods, /datetime="2026-03-01"/);
    assert.match(periods, /Asia\/Shanghai/);
    assert.doesNotMatch(periods, /<span>UTC<\/span>/);
    assert.match(changes, /id="cost-change-CNY"/);
    assert.match(changes, /6\.25005/);
    const overview = await browser('/');
    const group = overview.match(/<div[^>]+data-comparison-provider="moonshot" data-comparison-state="ready"[\s\S]*?<\/ul>/)?.[0] ?? '';
    assert.match(group, /Asia\/Shanghai/);
    assert.match(group, /datetime="2026-03-02"/);
    assert.match(group, /datetime="2026-02-02"/);
    assert.match(group, /data-comparison-currency="CNY" data-comparison-delta="2.74999"/);
    assert.match(group, new RegExp('provider=moonshot&amp;period=monthToDate&amp;connectionId=' + connectionId));
    assert.deepEqual(await collectionState(), atReleaseState);

    await setClock('2026-03-01T22:59:59.999Z');
    const waiting = await browser('/');
    assert.match(waiting, /data-comparison-provider="moonshot" data-comparison-state="waiting_for_period"/);
    assert.match(waiting, /Waiting for enough complete days in Asia\/Shanghai to compare with last month\./);
    await setClock(release);

    await seedConnection(otherId, 'Synthetic Kimi USD account', 'global');
    const unscoped = {provider:'moonshot', period:'day'};
    assert.deepEqual(await rest(unscoped), ready);
    assert.equal((await rest({...args, connectionId:otherId})).state, 'unavailable');
    await importDay('2026-03-01', otherId);
    await importDay(next, otherId);
    assert.equal((await rest(unscoped)).state, 'ambiguous_scope');
    const inUsd = {...args, connectionId:otherId};
    const usd = await rest(inUsd);
    assertTotals(usd, 'USD', '6.25005', '0', '6.25005');
    assert.deepEqual(await mcp(inUsd), usd);
    assert.deepEqual(await rest(), ready);
    assert.match(await browser('/costs/changes?' + query), /<select name="connectionId"/);
    for (const malformed of ['connectionId=invalid', 'connectionId=' + connectionId + '&connectionId=' + otherId]) {
      assert.equal((await request(api + 'provider=moonshot&' + malformed, {headers:bearer})).status, 400);
      const invalidSelection = await browser('/costs/changes?provider=moonshot&' + malformed);
      assert.match(invalidSelection, /<select name="connectionId"/);
      assert.doesNotMatch(invalidSelection, /id="cost-change-(CNY|USD)"/);
    }
    const invalidTool = await mcpRequest({...args, connectionId:'invalid'});
    const invalidPayload = await invalidTool.json();
    assert.ok(invalidPayload.result?.isError || invalidPayload.error, JSON.stringify(invalidPayload));

    await revision(750005);
    await importDay(next);
    const corrected = await rest();
    assertTotals(corrected, 'CNY', '7.50005', '0', '7.50005');
    assert.deepEqual(await mcp(), corrected);

    await revision(null);
    await importDay(next);
    const withdrawn = await rest();
    assert.equal(withdrawn.state, 'unavailable');
    assert.deepEqual(withdrawn.comparisons, []);
    assert.deepEqual(withdrawn.gaps, [{currency:'CNY', currentObservedDays:0, previousObservedDays:1}]);
    assert.deepEqual(await mcp(), withdrawn);
    assert.doesNotMatch(await browser('/costs/changes?' + query), /id="cost-change-CNY"/);

    await revision(625005);
    await importDay(next);
    assert.deepEqual(await rest(), ready);

    await revision(625005, 'another-test-org');
    await importDay(next);
    const mixed = await rest();
    assert.equal(mixed.state, 'ambiguous_scope');
    assert.deepEqual(mixed.comparisons, [], 'an organization change cannot be combined with the previous billing account');
    assert.deepEqual(await mcp(), mixed);
    const {results:paths} = await DB.prepare('SELECT origin,path,count(*) AS count FROM fixture_reads GROUP BY origin,path ORDER BY origin,path').all();
    const successPaths = [
      '/v1/admin/organizations', '/v1/admin/organizations/billings/daily_bills',
      '/v1/admin/organizations/billings/product_bills', '/v1/admin/organizations/usage/completions'
    ];
    assert.deepEqual(paths, [
      ...successPaths.map(path => ({origin:'https://api.moonshot.ai', path, count:2})),
      ...successPaths.map(path => ({origin:'https://api.moonshot.cn', path, count:9}))
    ]);
  } finally {
    await server.close();
    await rm(root, {recursive:true, force:true});
  }
});
