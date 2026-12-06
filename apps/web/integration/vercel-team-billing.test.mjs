import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { formatMoney, t } from '../../../packages/i18n/src/index.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const locale = 'ja';
const billed = '5.250000000000000019';

async function settledConnections(db, count) {
  const read = db.prepare(`SELECT id,label,status,last_error FROM connections
    WHERE provider_id='vercel' ORDER BY label`);
  let rows = [];
  for (let attempt = 0; attempt < 30; attempt++) {
    ({ results: rows } = await read.all());
    if (rows.length === count && rows.every(row => row.status !== 'pending')) return rows;
    await delay(100);
  }
  assert.fail('Vercel collection did not settle: ' + JSON.stringify(rows));
}

test('Vercel team billing follows verified amounts, parent payers and empty reports through the wizard and backfill', { timeout: 30_000 }, async () => {
  const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-vercel-team-'));
  const configPath = join(root, 'wrangler.json');
  const bundle = join(root, 'worker');
  await cp(dirname(built), bundle, { recursive: true });
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await writeFile(fixture, `
    export { default } from ${JSON.stringify('./' + basename(config.main))};
    // Keep all queue jobs within the same Pacific day, with distinct observation times.
    const ActualDate = Date;
    const offset = ActualDate.parse('2026-11-27T18:00:00.000Z') - ${Date.now()};
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [ActualDate.now() + offset])); }
      static now() { return ActualDate.now() + offset; }
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const teamId = url.searchParams.get('teamId');
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      const profiles = new Map([
        ['Bearer fixture-token-team_exact', ['team_exact', 'team_exact']],
        ['Bearer fixture-token-team_child', ['team_child', 'org_parent']],
        ['Bearer fixture-token-team_exact_parent', ['team_exact', 'org_parent']],
        ['Bearer fixture-token-team_empty', ['team_exact', 'empty']],
        ['Bearer fixture-token-team_zero', ['team_exact', 'zero']],
        ['Bearer fixture-token-team_fraction', ['team_fraction', 'fraction']]
      ]);
      const [requestedTeam, payer] = profiles.get(request.headers.get('authorization')) ?? [];
      if (request.method !== 'GET' || url.origin !== 'https://api.vercel.com' ||
          url.pathname !== '/v1/billing/charges' || url.searchParams.has('orgId') ||
          !requestedTeam || teamId !== requestedTeam ||
          from !== '2026-11-26T08:00:00.000Z' || to !== '2026-11-27T08:00:00.000Z') {
        throw new Error('Unexpected upstream request in Vercel team test');
      }
      if (payer === 'empty') return new Response('',{headers:{'content-type':'application/jsonl'}});
      const data = {
        BillingAccountId: payer === 'zero' || payer === 'fraction' ? teamId : payer,
        SubAccountId: teamId,
        SubAccountName: 'Fixture team',
        SkuId: 'product_fixture',
        ServiceName: 'Fixture product',
        BillingCurrency: 'USD',
        ChargePeriodStart: from,
        ChargePeriodEnd: to,
        ChargeCategory: 'Usage',
        ChargeClass: null
      };
      if (payer === 'zero') return new Response(JSON.stringify({...data,BilledCost:'-0',EffectiveCost:0,
        ConsumedQuantity:0,ConsumedUnit:'Requests'}),
        {headers:{'content-type':'application/jsonl'}});
      if (payer === 'fraction') return new Response([0.25,0.75].map(BilledCost=>
        JSON.stringify({...data,BilledCost,EffectiveCost:BilledCost,ConsumedQuantity:1,ConsumedUnit:'Requests'})
      ).join('\\n'),{headers:{'content-type':'application/jsonl'}});
      const row = JSON.stringify(data).slice(0, -1);
      const creditRow = JSON.stringify({...data,ChargeCategory:'Credit',SkuId:'adjustment_fixture',ServiceName:'Fixture credit'}).slice(0, -1);
      // Keep long decimals as JSON number tokens so the test exercises lossless parsing.
      const charge = row + ',"BilledCost":8.000000000000000019,"EffectiveCost":10.45,"ListCost":12.1,"ContractedCost":11.75,' +
        '"ConsumedQuantity":12.500000000000000001,"ConsumedUnit":"Requests","PricingQuantity":10.45,"PricingUnit":"USD"}';
      const credit = creditRow + ',"BilledCost":-2.75,"EffectiveCost":-4.15,"ListCost":-3.4,"ContractedCost":-2.71}';
      return new Response(charge + '\\n' + credit + '\\n', {headers:{'content-type':'application/jsonl'}});
    };
  `);
  config.main = fixture;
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
      body: new URLSearchParams({ setupToken, password: token(), locale, timeZone: 'Asia/Tokyo', displayCurrency: 'USD' })
    });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const headers = { cookie, accept: 'text/html' };
    const wizard = '/connections/new/vercel';
    const page = await request(wizard + '?scope=team', { headers });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes(t(locale, 'connections.vercelTeamScope')));
    const action = html.match(/action="(\?\/connect(?:&amp;|&)scope=team)"/)?.[1];
    const scope = html.match(/name="vercelScope" value="(team)"/)?.[1];
    assert.ok(action && scope, 'the rendered form submits the directly billed team profile');
    const submit = async (label, teamId) => {
      const result = await request(wizard + action.replace('&amp;', '&'), {
        method: 'POST', headers: { ...headers, origin: base },
        body: new URLSearchParams({ label, vercelScope: scope, teamId, apiKey: 'fixture-token-' + label })
      });
      assert.equal(result.status, 200, label + ' should be queued for verification');
      assert.doesNotMatch(await result.text(), /fixture-token-/);
    };
    await submit('team_exact', 'team_exact');
    await submit('team_child', 'team_child');
    const [child, exact] = await settledConnections(DB, 2);
    assert.deepEqual([child.label, child.status, child.last_error], ['team_child', 'partial', 'vercel_organization_billed']);
    assert.deepEqual([exact.label, exact.status, exact.last_error], ['team_exact', 'connected', null]);
    const ledger = await DB.prepare(`SELECT connection_id,billing_account_key,mapping_version,source_type,
      focus_input_version,billing_currency,billed_cost,effective_cost,list_cost,contracted_cost,reported_cost
      FROM cost_records WHERE mapping_version <> 'vercel/team-payer-change' ORDER BY connection_id`).all();
    assert.deepEqual(ledger.results, [{
      connection_id: exact.id, billing_account_key: await accountKey('vercel', 'team/team_exact'),
      mapping_version: 'vercel/2', source_type: 'native_focus', focus_input_version: '1.3',
      billing_currency: 'USD', billed_cost: billed, effective_cost: '6.3', list_cost: '8.7',
      contracted_cost: '9.04', reported_cost: null
    }]);
    const readProvenance = id => DB.prepare(`SELECT p.charge_kind AS kind,p.observed_at AS observedAt,
      p.billed_cost AS billedCost,p.billing_account_key AS payer,m.observed_at AS ledgerAt
      FROM vercel_daily_charge_provenance p JOIN cost_records m
        ON m.connection_id=p.connection_id AND m.source_record_key=p.source_record_key
      WHERE p.connection_id=?`).bind(id).first();
    const adjustedProvenance = await readProvenance(exact.id);
    assert.equal(adjustedProvenance.kind,'adjustment');
    assert.equal(adjustedProvenance.observedAt,adjustedProvenance.ledgerAt);
    assert.equal(adjustedProvenance.billedCost,billed);
    assert.equal(adjustedProvenance.payer,await accountKey('vercel','team/team_exact'));
    assert.equal(await readProvenance(child.id),null);
    const readBreakdown = id => DB.prepare(`SELECT products,teams,team_unallocated AS unallocated,billed_cost AS billedCost,product_usage AS productUsage
      FROM vercel_daily_cost_breakdowns WHERE connection_id=?`).bind(id).first();
    const detail = await readBreakdown(exact.id);
    assert.equal(detail.billedCost,billed);
    assert.deepEqual(JSON.parse(detail.products),[{id:'adjustment_fixture',label:'Fixture credit',amount:'-2.75'},
      {id:'product_fixture',label:'Fixture product',amount:'8.000000000000000019'}]);
    assert.deepEqual(JSON.parse(detail.productUsage),[
      {id:'product_fixture',unit:'Requests',quantity:'12.500000000000000001',effectiveCost:'10.45'}
    ]);
    assert.deepEqual(JSON.parse(detail.teams),[{id:'team_exact',label:'Fixture team',amount:billed}]);
    assert.equal(detail.unallocated,'0');
    assert.equal(await readBreakdown(child.id),null);

    const directDetail = await request('/connections/' + exact.id + '?view=billing', { headers });
    assert.equal(directDetail.status, 200);
    const billing = await directDetail.text();
    assert.ok(billing.includes(t(locale, 'providerDashboard.amounts')));
    assert.ok(billing.includes(formatMoney(locale, 'USD', billed)));
    const childDetail = await request('/connections/' + child.id, { headers });
    assert.equal(childDetail.status, 200);
    assert.ok((await childDetail.text()).includes(t(locale, 'connections.vercelOrganizationBilled')));

    const readMetrics = async (endpoint, id) => {
      const result = await request('/api/v1/' + endpoint + '?' + new URLSearchParams({ connectionId: id }), {
        headers: { cookie, accept: 'application/json' }
      });
      assert.equal(result.status, 200);
      return (await result.json()).data;
    };
    const costRows = rows => rows
      .filter(row => ['vercel.daily_billed_cost', 'vercel.daily_effective_cost'].includes(row.metricId))
      .map(row => [row.metricId, row.resourceId, row.value, row.currency])
      .sort(([left], [right]) => left.localeCompare(right));
    const directRows = [
      ['vercel.daily_billed_cost', 'team/team_exact', billed, 'USD'],
      ['vercel.daily_effective_cost', 'team/team_exact', '6.3', 'USD']
    ];
    assert.deepEqual(costRows(await readMetrics('costs', exact.id)), [directRows[0]]);
    assert.deepEqual(costRows(await readMetrics('usage', exact.id)), [directRows[1]]);
    assert.deepEqual(await readMetrics('costs', child.id), []);

    await submit('team_exact_parent', 'team_exact');
    const [, , changed] = await settledConnections(DB, 3);
    assert.deepEqual([changed.label, changed.status, changed.last_error],
      ['team_exact_parent', 'partial', 'vercel_organization_billed']);
    const marker = await DB.prepare(`SELECT mapping_version,billed_cost,effective_cost,list_cost,contracted_cost,
      reported_cost,estimated_cost,manual_cost FROM cost_records WHERE connection_id=?`).bind(changed.id).all();
    assert.deepEqual(marker.results, [{
      mapping_version: 'vercel/team-payer-change', billed_cost: null, effective_cost: null,
      list_cost: null, contracted_cost: null, reported_cost: null, estimated_cost: null, manual_cost: null
    }]);
    assert.deepEqual(costRows(await readMetrics('costs', exact.id)), []);
    assert.deepEqual(costRows(await readMetrics('usage', exact.id)), []);
    assert.deepEqual(costRows(await readMetrics('exports', exact.id)), directRows);

    await submit('team_zero','team_exact');
    const zero = (await settledConnections(DB,4)).find(row => row.label === 'team_zero');
    assert.deepEqual(costRows(await readMetrics('costs', zero.id)),[['vercel.daily_billed_cost','team/team_exact','0','USD']]);
    const zeroProvenance = await readProvenance(zero.id);
    assert.equal(zeroProvenance.kind,'usage');
    assert.equal(zeroProvenance.billedCost,'0');
    await submit('team_empty','team_exact');
    const empty = (await settledConnections(DB,5)).find(row => row.label === 'team_empty');
    const receipt = await DB.prepare(`SELECT charge_period_start,charge_period_end,resource_id,billing_account_key,
      billed_cost,reported_cost,observed_at FROM cost_records WHERE connection_id=? AND mapping_version='vercel/empty-report'`).bind(empty.id).first();
    assert.ok(receipt, 'a successful routine empty response leaves a scoped receipt');
    assert.deepEqual([receipt.charge_period_start,receipt.charge_period_end,receipt.resource_id,receipt.billing_account_key,
      receipt.billed_cost,receipt.reported_cost],['2026-11-26T08:00:00.000Z','2026-11-27T08:00:00.000Z','team/team_exact',
      await accountKey('vercel','team/team_exact'),null,null]);
    assert.equal(await readProvenance(empty.id),null);
    assert.deepEqual(costRows(await readMetrics('costs',zero.id)),[]);
    assert.deepEqual(costRows(await readMetrics('usage',zero.id)),[]);
    assert.deepEqual(costRows(await readMetrics('exports',zero.id)),[
      ['vercel.daily_billed_cost','team/team_exact','0','USD'],['vercel.daily_effective_cost','team/team_exact','0','USD']]);

    const backfill = async connectionId => {
      const response = await request('/connections/'+connectionId+'?/history',{
        method:'POST',headers:{cookie,origin:base,accept:'application/json','x-sveltekit-action':'true'},
        body:new URLSearchParams({from:'2026-11-26',to:'2026-11-26'})
      });
      assert.equal(response.status,200);
      assert.equal((await response.json()).type,'success');
      for (let retry=0; retry<30; retry++) {
        const row = await DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(connectionId).first();
        if (row?.status === 'completed') {
          assert.equal(row.last_error,null);
          return;
        }
        await delay(100);
      }
      assert.fail('history collection did not complete');
    };
    await backfill(empty.id);
    assert.equal(await DB.prepare("SELECT COUNT(*) AS n FROM cost_records WHERE connection_id=? AND mapping_version='vercel/empty-report' AND observed_at>?")
      .bind(empty.id,receipt.observed_at).first('n'),1);
    await backfill(zero.id);
    const refreshed = await readProvenance(zero.id);
    assert.equal(refreshed.kind,'usage');
    assert.equal(refreshed.billedCost,'0');
    assert.equal(refreshed.observedAt,refreshed.ledgerAt);
    assert.ok(refreshed.observedAt > zeroProvenance.observedAt);
    const refreshedDetail = await readBreakdown(zero.id);
    assert.deepEqual(JSON.parse(refreshedDetail.products),[{id:'product_fixture',label:'Fixture product',amount:'0'}]);
    assert.deepEqual(JSON.parse(refreshedDetail.teams),[{id:'team_exact',label:'Fixture team',amount:'0'}]);
    assert.deepEqual(JSON.parse(refreshedDetail.productUsage),[
      {id:'product_fixture',unit:'Requests',quantity:'0',effectiveCost:'0'}
    ]);
    assert.equal(refreshedDetail.billedCost,'0');

    const latest = await DB.prepare(`SELECT mapping_version,billed_cost FROM cost_records WHERE billing_account_key=?
      ORDER BY observed_at DESC LIMIT 1`).bind(receipt.billing_account_key).first();
    assert.deepEqual(latest,{mapping_version:'vercel/2',billed_cost:'0'});
    await submit('team_fraction','team_fraction');
    const fraction=(await settledConnections(DB,6)).find(row=>row.label==='team_fraction');
    assert.deepEqual([fraction.status,fraction.last_error],['connected',null]);
    assert.deepEqual(costRows(await readMetrics('costs',fraction.id)),
      [['vercel.daily_billed_cost','team/team_fraction','1','USD']]);
    const fractionDetail=await readBreakdown(fraction.id);
    assert.equal(fractionDetail.billedCost,'1');
    assert.deepEqual(JSON.parse(fractionDetail.products),[{id:'product_fixture',label:'Fixture product',amount:'1'}]);
    assert.deepEqual(JSON.parse(fractionDetail.teams),[{id:'team_fraction',label:'Fixture team',amount:'1'}]);
    assert.deepEqual(JSON.parse(fractionDetail.productUsage),
      [{id:'product_fixture',unit:'Requests',quantity:'2',effectiveCost:'1'}]);

  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
