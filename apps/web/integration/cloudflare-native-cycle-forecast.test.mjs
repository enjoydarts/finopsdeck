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
const endpoint = 'https://api.cloudflare.com/client/v4/accounts/'+accountId;
const expectedReads = [endpoint+'/billable-usage/info',endpoint+'/subscriptions/'+subscription,
  endpoint+'/billable-usage?from=2026-12-15&to=2026-12-16'];

// This function is serialized into the Worker with only the explicit fixture values below.
function localUpstream(database,fixture) {
  const {accountId,apiKey,subscription,start,end,openingEnd,expectedReads,connection} = fixture;
  return async (input,init) => {
    const req = new Request(input,init);
    const db = database.getStore();
    await db.prepare('INSERT INTO fixture_provider_reads(url) VALUES (?)').bind(req.url).run();
    if (req.method !== 'GET' || req.headers.get('authorization') !== 'Bearer '+apiKey) {
      throw new Error('Unexpected native-cycle request credentials or method');
    }
    const envelope = result => Response.json({success:true,errors:[],result});
    if (req.url === expectedReads[0]) {
      return envelope({covered:true,subscriptions:[{id:subscription,start_timestamp:'2026-01-15T12:00:00Z',
        billing_cycle_anchor_timestamp:'2026-01-15T12:00:00Z'}]});
    }
    if (req.url === expectedReads[1]) {
      return envelope({id:subscription,state:'Paid',frequency:'monthly',current_period_start:start,current_period_end:end,
        rate_plan:{scope:'account',is_contract:false,externally_managed:false}});
    }
    if (req.url === expectedReads[2]) {
      if (await db.prepare('SELECT rotate FROM fixture_provider_mode').first('rotate')) {
        await db.prepare('UPDATE connections SET generation=generation+1 WHERE id=?').bind(connection.id).run();
      }
      return envelope([{BillingAccountId:accountId,BillingCurrency:'USD',ChargeCategory:'Usage',ChargeClass:null,
        ServiceName:'Workers',SubscriptionId:subscription,BillingPeriodStart:start,ChargePeriodStart:start,
        ChargePeriodEnd:openingEnd,BilledCost:0.25,CumulatedContractedCost:9900}]);
    }
    throw new Error('Unexpected native-cycle provider URL '+req.url);
  };
}

test('a guarded Cloudflare cycle review supplies the native-currency projection to Costs, Overview, REST and MCP',{timeout:30_000},async()=>{
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-cf-native-cycle-'));
  const bundle = join(root,'worker');
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const fixture = join(bundle,'native-cycle-fixture.mjs');
  const values = {accountId,apiKey,subscription,start,end,openingEnd,expectedReads,connection};
  await writeFile(fixture,[
    'import worker from '+JSON.stringify('./'+basename(config.main))+';',
    "import {AsyncLocalStorage} from 'node:async_hooks';",
    'const database = new AsyncLocalStorage();',
    'const clock = Date.parse('+JSON.stringify(now)+');',
    'globalThis.Date = class extends Date { constructor(...args){ super(...(args.length ? args : [clock])); } static now(){return clock;} };',
    'globalThis.fetch = ('+localUpstream.toString()+')(database,'+JSON.stringify(values)+');',
    'export default {...worker, fetch(request,env,ctx){return database.run(env.DB,()=>worker.fetch(request,env,ctx));}};'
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
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:secret(),locale:'en',timeZone:'UTC',displayCurrency:'EUR'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().find(line=>line.startsWith('finopsdeck_session=')).split(';',1)[0];
    const post = (path,body,session=cookie,origin=base) => request(path,{method:'POST',
      headers:{origin,cookie:session,accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(body)});
    const tokenAction = await (await post('/settings?/createToken',{label:'Native cycle read',days:'1'})).json();
    assert.equal(tokenAction.type,'success');
    const bearer = {authorization:'Bearer '+parse(tokenAction.data).token};
    const viewerToken = secret();
    const viewer = 'finopsdeck_session='+viewerToken;
    const payer = await accountKey('cloudflare',accountId);
    const scope = createHash('sha256').update(JSON.stringify(['cloudflare',subscription])).digest('hex');
    const receipt = DB.prepare('INSERT INTO cloudflare_daily_billing_receipts '+
      '(connection_id,charge_date,observed_at,billing_account_key,charges,subscription_scope) VALUES(?,?,?,?,?,?)');
    const encrypted = await encryptCredentials(encryptionKey,connection.id,{accountId,apiKey});
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_provider_reads(url TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_provider_mode(rotate INTEGER NOT NULL)'),
      DB.prepare('INSERT INTO fixture_provider_mode VALUES(0)'),
      DB.prepare("INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at) VALUES('viewer','viewer','active','en','UTC','EUR',?)").bind(now),
      DB.prepare("INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at) VALUES(?,'viewer',?)").bind(await digestToken(viewerToken),Date.parse(now)+3600_000),
      DB.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES(?,'cloudflare',?,'connected',?,?)")
        .bind(connection.id,connection.label,start,Date.parse(end)),
      DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES(?,?)').bind(connection.id,encrypted),
      ...[16,17,18].map((day,index)=>receipt.bind(connection.id,'2026-12-'+day,'2026-12-'+(day+1)+'T06:00:00.000Z',payer,
        JSON.stringify([['USD','cloudflare.daily_billed_usage_cost',String(index+1),start,false]]),scope))
    ]);
    const reads = async () => (await DB.prepare('SELECT url FROM fixture_provider_reads ORDER BY rowid').all()).results.map(row=>row.url);
    const billingPath = '/connections/'+connection.id+'/cloudflare-billing';
    const review = (session=cookie,origin=base) => post(billingPath+'?/read',{source:'cycle',page:'1'},session,origin);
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
    for (const path of [billingPath,'/','/costs?cloudflareForecastConnection='+connection.id]) {
      const html = await screen(path);
      assert.match(html,/data-cloudflare-native-cycle-forecast="ready"/,path);
      assert.match(html,/data-cloudflare-native-cycle-currency="USD"/,path);
    }
    const saved = await DB.prepare('SELECT generation,checked_at,payer_key,evidence FROM cloudflare_native_cycle WHERE connection_id=?')
      .bind(connection.id).first();
    assert.equal(saved.checked_at,now);
    assert.equal(saved.payer_key,payer);
    assert.equal(JSON.parse(saved.evidence).subscriptionScope,scope);
    for (const sensitive of [apiKey,accountId,subscription,encrypted]) assert.ok(!saved.evidence.includes(sensitive));
    await DB.prepare("UPDATE cloudflare_daily_billing_receipts SET subscription_scope=NULL WHERE connection_id=? AND charge_date='2026-12-17'")
      .bind(connection.id).run();
    const gap = await rest();
    assert.equal(gap.state,'waiting_for_history');
    assert.deepEqual([gap.rows[0].currency,gap.rows[0].forecast,gap.rows[0].reason],['USD',null,'subscription_unconfirmed']);
    assert.deepEqual(await reads(),expectedReads);

    await DB.prepare('UPDATE fixture_provider_mode SET rotate=1').run();
    const stale = await (await review()).json();
    assert.equal(stale.type,'failure');
    assert.equal(stale.status,409);
    assert.equal(parse(stale.data).error,'credentialsChanged');
    assert.equal(await rest(),undefined);
    assert.equal(await mcp(),undefined);
    assert.deepEqual(await reads(),[...expectedReads,...expectedReads]);
    assert.equal(await DB.prepare('SELECT generation FROM cloudflare_native_cycle WHERE connection_id=?').bind(connection.id).first('generation'),saved.generation);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
