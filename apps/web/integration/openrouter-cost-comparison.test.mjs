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

const workspace = fileURLToPath(new URL('..',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const fixtureNow = '2026-03-02T12:00:00.000Z';
const previous = '2026-02-28';
const current = '2026-03-01';
const previousMonth = '2026-02-01';
const selected = '0a000000-0000-4000-8000-000000000001';
const other = '0a000000-0000-4000-8000-000000000002';
const apiKey = 'synthetic-openrouter-management-key';
const exactAmount = '6.250000000000000001';
const reportRows = {
  [previousMonth]: [['vendor/chat-202611', 'Inference North', '0.25']],
  [previous]: [['vendor/chat-202611', 'Inference North', '1.25']],
  [current]: [['vendor/chat-202611', 'Inference North', exactAmount],
    ['vendor/chat-202611', 'Inference/West', '0.25'], ['vendor/embed-202612', 'Inference/West', '0.5']]
};

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./'+basename(entrypoint))};
    import {AsyncLocalStorage} from 'node:async_hooks';
    const binding = new AsyncLocalStorage();
    const RealDate = Date;
    let now = RealDate.parse(${JSON.stringify(fixtureNow)});
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    const clocked = handler => async (event,env,ctx) => {
      const fixture = await env.DB.prepare('SELECT at_ms,empty FROM fixture_state').first();
      now = fixture.at_ms;
      return binding.run({db:env.DB,empty:fixture.empty},()=>worker[handler](event,env,ctx));
    };
    export default {...worker,fetch:clocked('fetch'),queue:clocked('queue')};

    const reportRows = ${JSON.stringify(reportRows)};
    globalThis.fetch = async (input,init) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      const {db,empty} = binding.getStore();
      await db.prepare('INSERT INTO fixture_reads VALUES (?)').bind(url.pathname+url.search).run();
      if (request.method !== 'GET' || url.origin !== 'https://openrouter.ai' ||
          request.headers.get('authorization') !== ${JSON.stringify('Bearer '+apiKey)}) {
        throw new Error('Unexpected upstream request in OpenRouter fixture');
      }
      if (url.pathname === '/api/v1/credits' && !url.search) {
        return Response.json({data:{total_credits:100,total_usage:40}});
      }
      const date = url.searchParams.get('date');
      if (url.pathname !== '/api/v1/activity' || url.search !== '?date='+date || !reportRows[date]) {
        throw new Error('Unexpected OpenRouter Activity date or scope');
      }
      if (empty && date === ${JSON.stringify(current)}) return Response.json({data:[]});
      const rows = reportRows[date].map(([version,provider,usage],index) => {
        const row = {date:date+' 00:00:00', model:version.replace(/-\\d+$/,''), model_permaslug:version,
          endpoint_id:'synthetic-'+index, provider_name:provider, byok_usage_inference:20,
          requests:1, prompt_tokens:2, completion_tokens:3, reasoning_tokens:4, cached_tokens:5};
        // Preserve the upstream JSON number's original precision.
        return JSON.stringify(row).slice(0,-1)+',"usage":'+usage+'}';
      });
      return new Response('{"data":['+rows.join(',')+']}',{headers:{'content-type':'application/json'}});
    };
  `;
}

test('OpenRouter Activity history compares exact USD on Costs, Overview, REST and MCP and applies empty reimports', {timeout:45_000}, async () => {
  const built = join(workspace,'.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-openrouter-compare-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  const fixture = join(bundle,'upstream-fixture.mjs');
  await cp(dirname(built),bundle,{recursive:true});
  await writeFile(fixture,workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:encryptionKey}}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_state (at_ms INTEGER NOT NULL,empty INTEGER NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_reads (path TEXT NOT NULL)')
    ]);
    await DB.prepare('INSERT INTO fixture_state VALUES (?,0)').bind(Date.parse(fixtureNow)).run();
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const browser = async path => {
      const response = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200,path);
      return response.text();
    };
    const action = async (path,fields) => {
      const response = await request(path,{method:'POST',headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},
        body:new URLSearchParams(fields)});
      if (response.status !== 200) assert.equal(response.status,200,await response.text());
      const result = await response.json();
      assert.equal(result.type,'success',JSON.stringify(result));
      return JSON.parse(result.data);
    };
    const values = await action('/settings?/createToken',{label:'OpenRouter Worker integration',days:'1'});
    const bearer = {authorization:'Bearer '+values[values[0].token]};
    const seedConnection = (id,label) => DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,'openrouter',?,'connected',?,?)`).bind(id,label,fixtureNow,Date.parse(fixtureNow)+86_400_000);
    await DB.batch([
      seedConnection(selected,'Synthetic OpenRouter account'),
      DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
        .bind(selected,await encryptCredentials(encryptionKey,selected,{apiKey}))
    ]);

    const importDay = async date => {
      await action('/connections/'+selected+'?/history',{from:date,to:date});
      const progress = DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(selected);
      let latest;
      for (let attempt=0;attempt<60;attempt++) {
        latest = await progress.first();
        if (latest?.status !== 'pending') break;
        await delay(100);
      }
      assert.deepEqual(latest,{status:'completed',last_error:null});
    };
    for (const date of [previousMonth,previous,current]) await importDay(date);

    const args = {provider:'openrouter',period:'day',connectionId:selected};
    const api = '/api/v1/cost-changes';
    const query = '?' + new URLSearchParams(args);
    const rest = async (selection = args) => {
      const response = await request(api+'?'+new URLSearchParams(selection),{headers:bearer});
      if (response.status !== 200) assert.equal(response.status,200,await response.text());
      return (await response.json()).data;
    };
    assert.equal((await request(api+query)).status,401);
    const initial = await rest();
    assert.equal(initial.state,'ready');
    assert.deepEqual(initial.windows,{current:{start:current,end:'2026-03-02'},previous:{start:previous,end:current}});
    assert.equal(initial.comparisons.length,1);
    const {currency,current:total,previous:prior,delta,openRouterProviderCoverage,openRouterModelCoverage,services,resources} = initial.comparisons[0];
    assert.deepEqual([currency,total,prior,delta],['USD','7.000000000000000001','1.25','5.750000000000000001']);
    assert.equal(openRouterProviderCoverage,'complete');
    assert.equal(openRouterModelCoverage,'complete');
    const residual = {current:'0',previous:'0',delta:'0'};
    assert.deepEqual(services,{items:[
      {id:'provider/Inference%20North',label:'Inference North',current:exactAmount,previous:'1.25',delta:'5.000000000000000001'},
      {id:'provider/Inference%2FWest',label:'Inference/West',current:'0.75',previous:'0',delta:'0.75'}
    ],residual});
    assert.deepEqual(resources,{items:[
      {id:'model/vendor%2Fchat-202611',label:'vendor/chat-202611',current:'6.500000000000000001',previous:'1.25',delta:'5.250000000000000001'},
      {id:'model/vendor%2Fembed-202612',label:'vendor/embed-202612',current:'0.5',previous:'0',delta:'0.5'}
    ],residual});
    const currentCosts = async (collection = 'costs') => {
      const filter = new URLSearchParams({connectionId:selected,from:'2026-03-02',to:'2026-03-03'});
      const response = await request('/api/v1/'+collection+'?'+filter,{headers:bearer});
      assert.equal(response.status,200,collection);
      const {data} = await response.json();
      return data.filter(row=>row.metricId.endsWith('_inference_cost') && row.periodStart === current+'T00:00:00.000Z')
        .map(({metricId,value})=>[metricId,value]).sort();
    };
    const reportedSpend = [['openrouter.daily_inference_cost','7.000000000000000001']];
    assert.deepEqual(await currentCosts(), reportedSpend);

    const mcp = async () => {
      const response = await request('/mcp',{method:'POST',
        headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_cost_changes',arguments:args}})});
      assert.equal(response.status,200);
      return (await response.json()).result.structuredContent.data;
    };
    assert.deepEqual(await mcp(), initial);
    const overview = await browser('/');
    assert.match(overview,/data-comparison-provider="openrouter" data-comparison-state="ready"/);
    assert.match(overview,new RegExp('provider=openrouter&amp;period=monthToDate&amp;connectionId='+selected));
    const comparison = await browser('/costs/changes'+query);
    assert.match(comparison,/Synthetic OpenRouter account/);
    assert.match(comparison,/Inference\/West/);
    assert.match(comparison,/vendor\/embed-202612/);

    await seedConnection(other,'Another synthetic OpenRouter account').run();
    assert.equal((await rest({provider:'openrouter',period:'day'})).state,'ambiguous_scope');
    assert.equal((await rest({...args,connectionId:other})).state,'unavailable');
    assert.match(await browser('/costs/changes'+query),/<select name="connectionId"/);

    const changeFixture = empty => DB.prepare('UPDATE fixture_state SET at_ms=at_ms+60000,empty=?').bind(empty).run();
    await changeFixture(1);
    await importDay(current);
    const gap = await rest();
    assert.equal(gap.state,'unavailable');
    assert.deepEqual(gap.comparisons,[]);
    assert.deepEqual(gap.gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
    assert.deepEqual(await mcp(), gap);
    assert.deepEqual(await currentCosts(), []);
    assert.deepEqual(await currentCosts('exports'), [['openrouter.daily_byok_inference_cost','60'], ...reportedSpend]);
    assert.doesNotMatch(await browser('/costs/changes'+query),/vendor\/embed-202612/);

    await changeFixture(0);
    await importDay(current);
    assert.deepEqual(await rest(), initial);
    assert.deepEqual(await mcp(), initial);
    assert.deepEqual(await currentCosts(), reportedSpend);

    await changeFixture(0);
    await importDay(current);
    assert.deepEqual(await currentCosts(), reportedSpend);
    assert.deepEqual((await DB.prepare('SELECT path FROM fixture_reads ORDER BY rowid').all()).results.map(row=>row.path),
      [previousMonth,previous,current,current,current,current].flatMap(date=>['/api/v1/credits','/api/v1/activity?date='+date]));
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
