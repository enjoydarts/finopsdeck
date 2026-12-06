import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';

const { parse } = createRequire(import.meta.resolve('@sveltejs/kit/package.json'))('devalue');
const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const ids = ['alpha','beta','delta','gamma','zeta'];
const organizationId = 'org-neon-free-fixture';
const organizationPath = '/api/v2/organizations/' + organizationId;
const consumptionPath = '/api/v2/consumption_history/v2/projects';
const apiKey = 'neon-free-fixture-token';
const today = new Date();
const monthStart = Date.UTC(today.getUTCFullYear(),today.getUTCMonth()+1,1);
const date = day => new Date(monthStart + day * 86_400_000).toISOString();
const periodStart = date(0);
const periodEnd = new Date(Date.UTC(today.getUTCFullYear(),today.getUTCMonth()+2,1)).toISOString();

function upstream(context,{ids,organizationId,organizationPath,consumptionPath,apiKey,periodStart,periodEnd}) {
  return async (input,init) => {
    const request = new Request(input,init);
    const url = new URL(request.url);
    if (request.method !== 'GET' || request.redirect !== 'manual' || url.origin !== 'https://console.neon.tech' ||
        request.headers.get('authorization') !== 'Bearer ' + apiKey) throw new Error('Unexpected Neon fixture request');
    const {db,state} = context.getStore();
    await db.prepare('INSERT INTO fixture_free_requests VALUES (?,?,?)').bind(state.scan,url.pathname,url.search).run();
    if (url.pathname === organizationPath && !url.search) {
      return Response.json({id:organizationId,plan:'free',...(state.scan < 4 && {managed_by:'console'})});
    }
    const project = id => ({id,org_id:organizationId,name:'Fixture ' + id});
    if (url.pathname === '/api/v2/projects' && url.searchParams.get('org_id') === organizationId) {
      const cursor = url.searchParams.get('cursor');
      if (cursor === null) return Response.json({projects:ids.slice(0,4).map(project),pagination:{cursor:'last-project'}});
      if (cursor === 'last-project') return Response.json({projects:[project(ids[4])]});
    }
    if (url.pathname === consumptionPath) return new Response(null,{status:403});
    for (const id of ids) {
      if (url.pathname === '/api/v2/projects/' + id) {
        return Response.json({project:{
          ...project(id),owner:{subscription_type:'free_v3'},consumption_period_start:periodStart,consumption_period_end:periodEnd,
          compute_time_seconds:id === ids[0] ? 120000 + 60000 * state.scan : 0,
          settings:{quota:{compute_time_seconds:id === ids[0] ? 350000 : 0}}
        }});
      }
    }
    throw new Error('Unexpected Neon fixture route ' + url.pathname);
  };
}

function fixtureWorker(main) {
  const settings = {ids,organizationId,organizationPath,consumptionPath,apiKey,periodStart,periodEnd};
  return `
    import worker from ${JSON.stringify('./' + basename(main))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.state.now_ms ?? RealDate.now(); }
    };
    globalThis.fetch = (${upstream.toString()})(context,${JSON.stringify(settings)});
    const withClock = method => async (event,env,ctx) => {
      const state = await env.DB.prepare('SELECT * FROM fixture_free_clock').first();
      return context.run({db:env.DB,state},()=>worker[method](event,env,ctx));
    };
    export default {...worker,fetch:withClock('fetch'),queue:withClock('queue')};
  `;
}

test('Neon Free collection reads each native project through a history restriction and serves scoped allowance estimates',
  {timeout:90_000}, async () => {
    const config = JSON.parse(await readFile(built,'utf8'));
    const root = await mkdtemp(join(tmpdir(),'finopsdeck-neon-free-'));
    const bundle = join(root,'worker');
    const configPath = join(root,'wrangler.json');
    await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
    const fixture = join(bundle,'neon-free-fixture.mjs');
    await writeFile(fixture,fixtureWorker(config.main));
    config.main = fixture;
    config.assets.directory = resolve(dirname(built),config.assets.directory);
    await writeFile(configPath,JSON.stringify(config));
    const setupToken = token();
    const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}]});
    try {
      const base = (await server.listen()).url.origin;
      const {DB} = await server.getWorker().getEnv();
      for (const file of (await readdir(migrations)).filter(file=>file.endsWith('.sql')).sort()) {
        const sql = await readFile(new URL(file,migrations),'utf8');
        await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
      }
      await DB.batch([
        DB.prepare('CREATE TABLE fixture_free_clock (scan INTEGER, now_ms INTEGER)'),
        DB.prepare('INSERT INTO fixture_free_clock VALUES (1,?)').bind(Date.parse(date(1))),
        DB.prepare('CREATE TABLE fixture_free_requests (scan INTEGER, path TEXT, query TEXT)')
      ]);
      const request = (path,options) => server.fetch(base + path,{redirect:'manual',...options});
      const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
        body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
      assert.equal(setup.status,303);
      const cookie = setup.headers.getSetCookie().find(line=>line.startsWith('finopsdeck_session=')).split(';',1)[0];
      const post = async (path,fields) => {
        const response = await request(path,{method:'POST',
          headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(fields)});
        assert.equal(response.status,200,path);
        const result = await response.json();
        assert.equal(result.type,'success',path);
        return result;
      };
      const credentials = await post('/settings?/createToken',{label:'Free compute reader',days:'30'});
      const bearer = {authorization:'Bearer ' + parse(credentials.data).token};
      await post('/connections/new/neon?/connect',{label:'Neon Free fixture',organizationId,apiKey});

      const finishScan = async scan => {
        const query = DB.prepare(`SELECT id, status, last_error, collection_sources FROM connections WHERE provider_id='neon'
          AND status<>'pending' AND collection_cursor IS NULL AND lease_token IS NULL AND last_attempt_at=?`).bind(Date.parse(date(scan)));
        let row;
        for (let i = 0; i < 120 && !(row = await query.first()); i++) await delay(100);
        assert.ok(row,'the queued project partitions completed for scan ' + scan);
        assert.deepEqual([row.status,row.last_error],['connected',null]);
        assert.deepEqual(JSON.parse(row.collection_sources).find(source=>source.id === 'consumption'),
          {id:'consumption',status:'unavailable',restriction:'plan_required'});
        const {results} = await DB.prepare('SELECT path,query FROM fixture_free_requests WHERE scan=?').bind(scan).all();
        assert.equal(results.filter(r=>r.path === organizationPath).length,1);
        assert.deepEqual(results.filter(r=>r.path === '/api/v2/projects').map(r=>new URLSearchParams(r.query).get('cursor')),
          [null,'last-project']);
        assert.deepEqual(results.filter(r=>r.path.startsWith('/api/v2/projects/')).map(r=>r.path).sort(),
          ids.map(id=>'/api/v2/projects/' + id));
        assert.deepEqual(results.filter(r=>r.path === consumptionPath).map(r=>new URLSearchParams(r.query).get('project_ids')).sort(),
          ['alpha,beta,delta','gamma,zeta']);
        return row.id;
      };
      const connectionId = await finishScan(1);
      const collect = async scan => {
        await DB.prepare('UPDATE fixture_free_clock SET scan=?,now_ms=?').bind(scan,Date.parse(date(scan))).run();
        await post('/connections?/collect',{connectionId});
        await finishScan(scan);
      };
      const path = '/api/v1/neon-free-compute?connectionId=' + connectionId;
      const read = async () => {
        const response = await request(path,{headers:bearer});
        assert.equal(response.status,200);
        const envelope = await response.json();
        const mcp = await request('/mcp',{method:'POST',
          headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
            params:{name:'get_neon_free_compute',arguments:{connectionId,page:1}}})});
        assert.equal(mcp.status,200);
        const result = (await mcp.json()).result;
        assert.equal(result.structuredContent.asOf,envelope.meta.asOf);
        assert.deepEqual(result.structuredContent.data,envelope.data);
        return envelope.data;
      };
      assert.equal((await request(path)).status,401);
      const first = await read();
      assert.equal(first.rows[0]?.report?.forecast.state,'insufficient_evidence');
      await collect(2);
      await collect(3);
      const requestCount = () => DB.prepare('SELECT count(*) AS n FROM fixture_free_requests').first('n');
      const beforeReads = await requestCount();
      const current = await read();
      assert.deepEqual([current.plan,current.inventoryComplete,current.inventoryAt,current.page,current.total,current.hasNext],
        ['free',true,date(3),1,5,false]);
      assert.deepEqual([current.source.meter,current.source.quality,current.source.allowance],
        ['neon_project_compute_time_seconds','approximate','published_standard_free_plan']);
      assert.deepEqual(current.rows.map(row=>[row.resourceId,row.name]),ids.map(id=>['project/'+id,'Fixture '+id]));
      const [active,...idle] = current.rows;
      assert.deepEqual(active.samples,[
        {observedAt:date(1),usedCuSeconds:'180000'},{observedAt:date(2),usedCuSeconds:'240000'},{observedAt:date(3),usedCuSeconds:'300000'}
      ]);
      const report = active.report;
      assert.equal(report.state,'ready');
      assert.deepEqual([report.observedAt,report.periodStart,report.resetAt],[date(3),periodStart,periodEnd]);
      assert.deepEqual([report.usedCuSeconds,report.limitCuSeconds,report.remainingCuSeconds,report.percentUsed,report.configuredLimitCuSeconds],
        ['300000','360000','60000','83.333333333333333333','350000']);
      assert.deepEqual(report.forecast,{state:'estimated',estimatedAt:date(4),earliestAt:date(4),latestAt:date(4)});
      for (const {report} of idle) {
        assert.deepEqual([report.usedCuSeconds,report.remainingCuSeconds,report.percentUsed,report.configuredLimitCuSeconds,report.forecast.state],
          ['0','360000','0',null,'no_growth']);
      }
      const detail = await request('/connections/' + connectionId + '/neon-free-compute',{headers:{cookie,accept:'text/html'}});
      assert.equal(detail.status,200);
      const html = await detail.text();
      assert.match(html,/approximate/i);
      assert.match(html,/Fixture alpha/);
      assert.equal(await requestCount(),beforeReads,'saved data serves REST, MCP and the detail page');
      assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM cost_records WHERE connection_id=?').bind(connectionId).first('n'),0);

      await collect(4);
      const unconfirmed = await read();
      assert.deepEqual([unconfirmed.plan,unconfirmed.inventoryComplete,unconfirmed.rows],['unconfirmed',false,[]]);
    } finally {
      await server.close();
      await rm(root,{recursive:true,force:true});
    }
  });
