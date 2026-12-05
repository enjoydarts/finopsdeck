import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {cp,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createTestHarness,unstable_splitSqlQuery} from 'wrangler';
import {digestToken,encryptCredentials} from '../../../packages/core/src/security.ts';
import {accountKey} from '../../../packages/providers/src/cost-mapping.ts';

const {parse} = createRequire(import.meta.resolve('@sveltejs/kit/package.json'))('devalue');
const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const secret = () => randomBytes(32).toString('base64url');
const connection = {id:'cf300000-0000-4000-8000-000000000001',label:'Synthetic Cloudflare cycle'};
const accountId = 'e'.repeat(32);
const subscription = 'cycle-paygo-fixture';
const apiKey = 'synthetic-cycle-token';
const now = '2026-12-19T08:00:00.000Z';
const start = '2026-12-15T12:00:00.000Z';
const openingEnd = '2026-12-16T00:00:00.000Z';
const end = '2027-01-15T12:00:00.000Z';
const closingStart = '2027-01-15T00:00:00.000Z';
const closingDayEnd = '2027-01-16T00:00:00.000Z';
const afterClosingDay = '2027-01-16T08:00:00.000Z';
const nextEnd = '2027-02-15T12:00:00.000Z';
const endpoint = 'https://api.cloudflare.com/client/v4/accounts/'+accountId;
const expectedReads = [endpoint+'/billable-usage/info',endpoint+'/subscriptions/'+subscription,
  endpoint+'/billable-usage?from=2026-12-15&to=2026-12-16'];
const closingRead = endpoint+'/billable-usage?from=2026-12-15&to=2027-01-16';
const nextOpeningRead = endpoint+'/billable-usage?from=2027-01-15&to=2027-01-16';
const backtestMarker = /data-cloudflare-native-cycle-backtest[=\s>]/;
const outcomeAction = /data-cloudflare-native-cycle-outcome-source/;
const usd = amount => ({currency:'USD',amount});

// This function is serialized into the Worker with only the explicit fixture values below.
function localUpstream(database,fixture) {
  const {accountId,apiKey,subscription,start,end,openingEnd,closingStart,closingDayEnd,nextEnd,
    expectedReads,closingRead,nextOpeningRead,connection} = fixture;
  return async (input,init) => {
    const req = new Request(input,init);
    const {db} = database.getStore();
    await db.prepare('INSERT INTO fixture_provider_reads(url) VALUES (?)').bind(req.url).run();
    if (req.method !== 'GET' || req.headers.get('authorization') !== 'Bearer '+apiKey) {
      throw new Error('Unexpected native-cycle request credentials or method');
    }
    const envelope = result => Response.json({success:true,errors:[],result});
    const usage = (anchor,from,to,cost) => envelope([{BillingAccountId:accountId,BillingCurrency:'USD',
      ChargeCategory:'Usage',ChargeClass:null,ServiceName:'Workers',SubscriptionId:subscription,BillingPeriodStart:anchor,
      ChargePeriodStart:from,ChargePeriodEnd:to,BilledCost:cost,CumulatedContractedCost:9900}]);
    if (req.url === expectedReads[0]) {
      return envelope({covered:true,subscriptions:[{id:subscription,start_timestamp:'2026-01-15T12:00:00Z',
        billing_cycle_anchor_timestamp:'2026-01-15T12:00:00Z'}]});
    }
    if (req.url === expectedReads[1]) {
      const next = Date.now() >= Date.parse(end);
      return envelope({id:subscription,state:'Paid',frequency:'monthly',current_period_start:next ? end : start,
        current_period_end:next ? nextEnd : end,
        rate_plan:{scope:'account',is_contract:false,externally_managed:false}});
    }
    if (req.url === expectedReads[2]) return usage(start,start,openingEnd,0.25);
    if (req.url === closingRead) return usage(start,closingStart,end,1.5);
    if (req.url === nextOpeningRead) {
      if (await db.prepare('SELECT rotate FROM fixture_provider_mode').first('rotate')) {
        await db.prepare('UPDATE connections SET generation=generation+1 WHERE id=?').bind(connection.id).run();
      }
      return usage(end,end,closingDayEnd,0.75);
    }
    throw new Error('Unexpected native-cycle provider URL '+req.url);
  };
}

test('Cloudflare surfaces the first issued native cycle projection and scores it after a guarded closing review',{timeout:30_000},async()=>{
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-cf-native-cycle-'));
  const bundle = join(root,'worker');
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const fixture = join(bundle,'native-cycle-fixture.mjs');
  const values = {accountId,apiKey,subscription,start,end,openingEnd,closingStart,closingDayEnd,nextEnd,
    expectedReads,closingRead,nextOpeningRead,connection};
  await writeFile(fixture,[
    'import worker from '+JSON.stringify('./'+basename(config.main))+';',
    "import {AsyncLocalStorage} from 'node:async_hooks';",
    'const database = new AsyncLocalStorage();',
    'const RealDate = Date;',
    'globalThis.Date = class extends RealDate {',
    '  constructor(...args){super(...(args.length ? args : [Date.now()]));}',
    '  static now(){return database.getStore()?.time ?? RealDate.now();}',
    '};',
    'globalThis.fetch = ('+localUpstream.toString()+')(database,'+JSON.stringify(values)+');',
    'export default {...worker, async fetch(request,env,ctx){',
    '  const instant = await env.DB.prepare("SELECT instant FROM fixture_clock").first("instant");',
    '  return database.run({db:env.DB,time:RealDate.parse(instant)},()=>worker.fetch(request,env,ctx));',
    '}};'
  ].join('\n'));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  const configPath = join(root,'wrangler.json');
  await writeFile(configPath,JSON.stringify(config));
  const setupToken = secret();
  const encryptionKey = secret();
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:encryptionKey}}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    await DB.batch([DB.prepare('CREATE TABLE fixture_clock(instant TEXT NOT NULL)'),
      DB.prepare('INSERT INTO fixture_clock VALUES(?)').bind(now)]);
    const advance = instant => DB.prepare('UPDATE fixture_clock SET instant=?').bind(instant).run();
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:secret(),locale:'en',timeZone:'UTC',displayCurrency:'EUR'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().find(line=>line.startsWith('finopsdeck_session=')).split(';',1)[0];
    const post = (path,body,session=cookie,origin=base) => request(path,{method:'POST',
      headers:{origin,cookie:session,accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(body)});
    const tokenAction = await (await post('/settings?/createToken',{label:'Native cycle read',days:'30'})).json();
    assert.equal(tokenAction.type,'success');
    const bearer = {authorization:'Bearer '+parse(tokenAction.data).token};
    const viewerToken = secret();
    const viewer = 'finopsdeck_session='+viewerToken;
    const payer = await accountKey('cloudflare',accountId);
    const scope = createHash('sha256').update(JSON.stringify(['cloudflare',subscription])).digest('hex');
    const receipt = DB.prepare('INSERT INTO cloudflare_daily_billing_receipts '+
      '(connection_id,charge_date,observed_at,billing_account_key,charges,subscription_scope) VALUES(?,?,?,?,?,?)');
    const setScope = DB.prepare('UPDATE cloudflare_daily_billing_receipts SET subscription_scope=? WHERE connection_id=? AND charge_date=?');
    const usageCharges = amount => JSON.stringify([['USD','cloudflare.daily_billed_usage_cost',amount,start,false]]);
    const encrypted = await encryptCredentials(encryptionKey,connection.id,{accountId,apiKey});
    const expires = Date.parse('2027-01-18T00:00:00.000Z');
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_provider_reads(url TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_provider_mode(rotate INTEGER NOT NULL)'),
      DB.prepare('INSERT INTO fixture_provider_mode VALUES(0)'),
      DB.prepare('UPDATE sessions SET expires_at=?').bind(expires),
      DB.prepare("INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at) VALUES('viewer','viewer','active','en','UTC','EUR',?)").bind(now),
      DB.prepare("INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at) VALUES(?,'viewer',?)").bind(await digestToken(viewerToken),expires),
      DB.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES(?,'cloudflare',?,'connected',?,?)")
        .bind(connection.id,connection.label,start,Date.parse(end)),
      DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES(?,?)').bind(connection.id,encrypted),
      ...[16,17,18].map((day,index)=>receipt.bind(connection.id,'2026-12-'+day,'2026-12-'+(day+1)+'T06:00:00.000Z',payer,
        usageCharges(String(index+1)),scope))
    ]);
    const reads = async () => (await DB.prepare('SELECT url FROM fixture_provider_reads ORDER BY rowid').all()).results.map(row=>row.url);
    const billingPath = '/connections/'+connection.id+'/cloudflare-billing';
    const review = (session=cookie,origin=base) => post(billingPath+'?/read',{source:'cycle',page:'1'},session,origin);
    const reviewOutcome = (session=cookie,origin=base) => post(billingPath+'?/read',{source:'cycleOutcome',page:'1'},session,origin);
    const forecastScreens = [billingPath,'/','/costs?cloudflareForecastConnection='+connection.id];
    const rest = async () => {
      const response = await request('/api/v1/forecast?connectionId='+connection.id,{headers:bearer});
      assert.equal(response.status,200);
      return (await response.json()).meta.cloudflareBillingCycle;
    };
    const mcp = async () => {
      const response = await request('/mcp',{method:'POST',headers:{...bearer,'content-type':'application/json',
        accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name:'get_forecast',arguments:{connectionId:connection.id}}})});
      assert.equal(response.status,200);
      return (await response.json()).result.structuredContent.data.cloudflareBillingCycle;
    };
    const screen = async path => {
      const response = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200);
      return response.text();
    };

    assert.equal((await review(viewer)).status,403);
    assert.equal((await review(cookie,'https://untrusted.example')).status,403);
    assert.equal(await rest(),undefined);
    assert.deepEqual(await reads(),[]);

    const reviewed = await (await review()).json();
    assert.equal(reviewed.type,'success',JSON.stringify(reviewed));
    const {report} = parse(reviewed.data);
    assert.equal(report.source,'cycle');
    const expected = {state:'ready',connection,checkedAt:now,periodStart:start,periodEnd:end,expectedThrough:'2026-12-19T00:00:00.000Z',
      subscriptionCount:1,rows:[{currency:'USD',observedDays:3,observed:{currency:'USD',amount:'6.25'},forecast:{currency:'USD',amount:'61.25'},
        scenarioRange:{low:{currency:'USD',amount:'33.75'},high:{currency:'USD',amount:'88.75'}},reason:'projected'}]};
    assert.deepEqual(report.cycle,expected);
    assert.deepEqual(await reads(),expectedReads);
    assert.deepEqual(await rest(),expected);
    assert.deepEqual(await mcp(),expected);
    for (const path of forecastScreens) {
      const html = await screen(path);
      assert.match(html,/data-cloudflare-native-cycle-forecast="ready"/,path);
      assert.match(html,/data-cloudflare-native-cycle-currency="USD"/,path);
      assert.doesNotMatch(html,backtestMarker,path);
    }
    assert.doesNotMatch(await screen(billingPath),outcomeAction);
    const saved = await DB.prepare('SELECT generation,checked_at,payer_key,evidence FROM cloudflare_native_cycle WHERE connection_id=?')
      .bind(connection.id).first();
    assert.equal(saved.checked_at,now);
    assert.equal(saved.payer_key,payer);
    assert.equal(JSON.parse(saved.evidence).subscriptionScope,scope);
    for (const sensitive of [apiKey,accountId,subscription,encrypted]) assert.ok(!saved.evidence.includes(sensitive));
    await setScope.bind(null,connection.id,'2026-12-17').run();
    const gap = await rest();
    assert.equal(gap.state,'waiting_for_history');
    assert.deepEqual([gap.rows[0].currency,gap.rows[0].forecast,gap.rows[0].reason],['USD',null,'subscription_unconfirmed']);
    assert.deepEqual(await reads(),expectedReads);

    await DB.batch([
      setScope.bind(scope,connection.id,'2026-12-17'),
      receipt.bind(connection.id,'2026-12-19','2026-12-20T06:00:00.000Z',payer,usageCharges('4'),scope)
    ]);
    await advance('2026-12-20T08:00:00.000Z');
    assert.deepEqual((await rest()).rows[0].forecast,usd('76.5'));
    assert.deepEqual(await reads(),expectedReads);
    const rereviewed = await (await review()).json();
    assert.equal(rereviewed.type,'success',JSON.stringify(rereviewed));
    assert.deepEqual(parse(rereviewed.data).report.cycle.rows[0].forecast,usd('76.5'));
    const activeReads = [...expectedReads,...expectedReads];
    assert.deepEqual(await reads(),activeReads);

    const remainder = Array.from({length:26},(_,index)=>{
      const from = Date.UTC(2026,11,20+index);
      const date = new Date(from).toISOString().slice(0,10);
      const nextDay = new Date(from+86_400_000).toISOString().slice(0,10);
      return receipt.bind(connection.id,date,nextDay+'T06:00:00.000Z',payer,usageCharges('2'),scope);
    });
    await DB.batch([
      DB.prepare("UPDATE cloudflare_daily_billing_receipts SET charges=? WHERE connection_id=? AND charge_date='2026-12-19'")
        .bind(usageCharges('2'),connection.id),
      ...remainder
    ]);
    const pending = {periodStart:start,periodEnd:end,issuedAt:now,requiresClosingReview:false,
      rows:[{currency:'USD',forecast:usd('61.25'),actual:null,actualAsOf:null,absoluteError:null}]};
    await advance(end);
    assert.deepEqual((await rest())?.backtest,pending);
    assert.deepEqual((await mcp())?.backtest,pending);
    assert.doesNotMatch(await screen(billingPath),outcomeAction);
    const early = await (await reviewOutcome()).json();
    assert.equal(early.type,'failure');
    assert.equal(early.status,400);
    assert.deepEqual(await reads(),activeReads);

    await advance(afterClosingDay);
    const readyForReview = {...pending,requiresClosingReview:true};
    assert.deepEqual((await rest())?.backtest,readyForReview);
    assert.deepEqual((await mcp())?.backtest,readyForReview);
    assert.match(await screen(billingPath),outcomeAction);
    assert.equal((await reviewOutcome(viewer)).status,403);
    assert.equal((await reviewOutcome(cookie,'https://untrusted.example')).status,403);
    assert.deepEqual(await reads(),activeReads);

    const closed = await (await reviewOutcome()).json();
    assert.equal(closed.type,'success',JSON.stringify(closed));
    const {report:outcome} = parse(closed.data);
    assert.equal(outcome.source,'cycleOutcome');
    const scored = {...readyForReview,
      rows:[{currency:'USD',forecast:usd('61.25'),actual:usd('61.75'),actualAsOf:afterClosingDay,absoluteError:usd('0.5')}]};
    assert.deepEqual(outcome.cycle.backtest,scored);
    const reviewedReads = [...activeReads,expectedReads[0],closingRead];
    assert.deepEqual(await reads(),reviewedReads);
    assert.deepEqual((await rest())?.backtest,scored);
    assert.deepEqual((await mcp())?.backtest,scored);
    for (const path of forecastScreens) {
      const html = await screen(path);
      assert.match(html,backtestMarker,path);
      assert.match(html,/data-cloudflare-native-cycle-backtest-currency="USD"/,path);
    }
    assert.match(await screen(billingPath),outcomeAction);

    await setScope.bind('0'.repeat(64),connection.id,'2027-01-14').run();
    assert.deepEqual((await rest())?.backtest,readyForReview);
    await setScope.bind(scope,connection.id,'2027-01-14').run();
    assert.deepEqual((await rest())?.backtest,scored);
    assert.deepEqual(await reads(),reviewedReads);

    await DB.prepare('UPDATE fixture_provider_mode SET rotate=1').run();
    const stale = await (await review()).json();
    assert.equal(stale.type,'failure');
    assert.equal(stale.status,409);
    assert.equal(parse(stale.data).error,'credentialsChanged');
    assert.equal(await rest(),undefined);
    assert.equal(await mcp(),undefined);
    assert.deepEqual(await reads(),[...reviewedReads,expectedReads[0],expectedReads[1],nextOpeningRead]);
    assert.equal(await DB.prepare('SELECT generation FROM cloudflare_native_cycle WHERE connection_id=?').bind(connection.id).first('generation'),saved.generation);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
