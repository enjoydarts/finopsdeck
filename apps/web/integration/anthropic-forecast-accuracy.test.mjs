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

const id='a0000000-0000-4000-8000-000000000001';
const first='2026-03-24T12:00:00.000Z';
const issued='2026-03-25T12:00:00.000Z';
const later='2026-03-25T16:00:00.000Z';
const next='2026-03-26T10:00:00.000Z';
const end='2026-04-01T09:00:00.000Z';
const token=()=>randomBytes(32).toString('base64url');
const usd=amount=>({amount,currency:'USD'});

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./'+basename(entrypoint))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const store=new AsyncLocalStorage();
    const RealDate=Date;
    globalThis.Date=class extends RealDate {
      constructor(...args){super(...(args.length ? args : [Date.now()]));}
      static now(){return store.getStore()?.time ?? RealDate.now();}
    };
    const wrapped=new WeakSet();
    const clocked=handler=>async (event,env,ctx)=>{
      const db=env.DB;
      if (!wrapped.has(db)) {
        const prepare=db.prepare.bind(db);
        db.prepare=query=>prepare(query.includes('INSERT INTO utc_forecast_samples') ? query.replaceAll(
          "strftime('%Y-%m-%dT%H:%M:%fZ','now')","(SELECT instant FROM fixture_clock)") : query);
        wrapped.add(db);
      }
      const at=await db.prepare('SELECT instant FROM fixture_clock').first('instant');
      const result=await store.run({db,time:RealDate.parse(at)},()=>worker[handler](event,env,ctx));
      if (handler==='queue') {
        for (const {body} of event.messages) await db.prepare('INSERT INTO fixture_jobs VALUES(?,?)')
          .bind(body.observedAt,body.historyDate ?? null).run();
      }
      return result;
    };
    export default {...worker,fetch:clocked('fetch'),queue:clocked('queue')};
    globalThis.fetch=async (input,init)=>{
      const req=new Request(input,init);
      const url=new URL(req.url),params=url.searchParams;
      const {db,time}=store.getStore();
      const at=new RealDate(time).toISOString();
      await db.prepare('INSERT INTO fixture_reads VALUES(?,?,?)').bind(at,url.pathname,params.get('limit')).run();
      const cost=url.pathname==='/v1/organizations/analytics/cost';
      const history=params.get('limit')==='1';
      if (req.method!=='GET' || url.origin!=='https://api.anthropic.com' || (!cost && url.pathname!=='/v1/organizations/analytics/usage') ||
          req.headers.get('x-api-key')!=='fixture-anthropic' || params.get('time_bucket_width')!==(history ? null : '1d') || params.size!==(history ? 3 : 4)) {
        throw new Error('Unexpected Anthropic fixture request');
      }
      const data=[];
      const start=RealDate.parse(params.get('starting_at')),end=RealDate.parse(params.get('ending_at'));
      if (!Number.isFinite(start) || !Number.isFinite(end) || end-start!==Number(params.get('limit'))*86400000) {
        throw new Error('Unexpected Anthropic fixture report dates');
      }
      if (cost) for (let day=start;day<end;day+=86400000) {
        const starting_at=new RealDate(day).toISOString(),date=starting_at.slice(0,10);
        if (!date.startsWith('2026-03-')) continue;
        const amount=date==='2026-03-01' && at>=${JSON.stringify(later)} ? '400' :
          date==='2026-03-25' ? '300' : date==='2026-03-30' ? '-100' : date==='2026-03-31' ? '0' : '200';
        data.push({starting_at,ending_at:new RealDate(day+86400000).toISOString(),group:{},cost:{amount,currency:'USD'}});
      }
      return Response.json({data_refreshed_at:at,has_more:false,next_page:null,data});
    };
  `;
}

test('Anthropic queue issues the USD prediction once and serves verified daily and month-end errors', {timeout:60_000}, async()=>{
  const built=fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url));
  const config=JSON.parse(await readFile(built,'utf8'));
  const root=await mkdtemp(join(tmpdir(),'finopsdeck-anthropic-forecast-'));
  const bundle=join(root,'worker');
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const fixture=join(bundle,'fixture.mjs');
  await writeFile(fixture,workerFixture(config.main));
  config.main=fixture;
  config.assets.directory=resolve(dirname(built),config.assets.directory);
  const configPath=join(root,'wrangler.json');
  await writeFile(configPath,JSON.stringify(config));
  const setupToken=token(),encryptionKey=token();
  const server=createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:encryptionKey}}]});
  try {
    const base=(await server.listen()).url.origin;
    const {DB}=await server.getWorker().getEnv();
    const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
    for (const file of (await readdir(migrations)).filter(file=>file.endsWith('.sql')).sort()) {
      await DB.batch(unstable_splitSqlQuery(await readFile(new URL(file,migrations),'utf8')).map(sql=>DB.prepare(sql)));
    }
    await DB.batch([DB.prepare('CREATE TABLE fixture_clock(instant TEXT NOT NULL)'),
      DB.prepare('INSERT INTO fixture_clock VALUES(?)').bind(first),DB.prepare('CREATE TABLE fixture_jobs(at TEXT, history TEXT)'),
      DB.prepare('CREATE TABLE fixture_reads(at TEXT, path TEXT, days TEXT)')]);
    const request=(path,options)=>server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup=await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie=setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const action=async(path,fields)=>{
      const response=await request(path,{method:'POST',headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},
        body:new URLSearchParams(fields)});
      const result=await response.json();
      assert.equal(result.type,'success',JSON.stringify(result));
      return result;
    };
    const values=JSON.parse((await action('/settings?/createToken',{label:'Anthropic accuracy fixture',days:'30'})).data);
    const bearer={authorization:'Bearer '+values[values[0].token]};
    const expires=Date.parse('2026-04-15T00:00:00.000Z');
    await DB.batch([DB.prepare('UPDATE sessions SET expires_at=?').bind(expires),
      DB.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES(?,'anthropic','Fixture Analytics','connected',?,?)")
        .bind(id,first,expires),DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES(?,?)')
        .bind(id,await encryptCredentials(encryptionKey,id,{apiKey:'fixture-anthropic'}))]);
    const collect=async(at,history)=>{
      await DB.prepare('UPDATE fixture_clock SET instant=?').bind(at).run();
      if (history) await action('/connections/'+id+'?/history',{from:history,to:history});
      else await action('/connections?/collect',{connectionId:id});
      const finished=DB.prepare('SELECT 1 FROM fixture_jobs WHERE at=? AND history IS ?').bind(at,history ?? null);
      for (let attempt=0; attempt<100 && !await finished.first(); attempt++) await delay(50);
      assert.ok(await finished.first(),'queue completed for '+at);
      const reads=await DB.prepare('SELECT path,days FROM fixture_reads WHERE at=? ORDER BY path').bind(at).all();
      assert.deepEqual(reads.results,['cost','usage'].map(name=>({path:'/v1/organizations/analytics/'+name,days:history?'1':'31'})));
    };
    const forecast=async()=>{
      const response=await request('/api/v1/forecast?connectionId='+id,{headers:bearer});
      assert.equal(response.status,200);
      return response.json();
    };
    const checkpoint=()=>DB.prepare(`SELECT observed_days,daily_amount,month_end_amount,captured_at,training_observed_at
      FROM utc_forecast_samples WHERE connection_id=? AND forecast_date='2026-03-25'`).bind(id).first();
    await collect(first,'2026-03-09');
    assert.equal(await DB.prepare('SELECT reported_cost FROM cost_records WHERE connection_id=?').bind(id).first('reported_cost'),'2');
    assert.equal(await DB.prepare('SELECT COUNT(*) n FROM utc_forecast_samples').first('n'),0);
    await collect(issued);
    const sample={observed_days:24,daily_amount:'2',month_end_amount:'62',captured_at:issued,training_observed_at:issued};
    assert.deepEqual(await checkpoint(),sample);
    assert.equal((await forecast()).data[0].backtest,null);
    await collect(later);
    assert.deepEqual(await checkpoint(),sample);
    await collect(next);
    assert.deepEqual((await forecast()).data[0].backtest,{scoredDays:1,meanAbsoluteError:usd('1')});
    await collect(end);
    const rest=await forecast();
    const expected={reportingPeriod:{timeZone:'UTC',periodStart:'2026-03-01',periodEnd:'2026-04-01'},
      forecastDate:'2026-03-25',issuedAt:issued,remainingDays:7,forecast:usd('62'),actual:usd('60'),absoluteError:usd('2')};
    assert.deepEqual(rest.meta.anthropicCoverage.lastMonthBacktests,[expected]);
    const mcp=await request('/mcp',{method:'POST',headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_forecast',arguments:{connectionId:id}}})});
    assert.equal(mcp.status,200);
    const {result}=await mcp.json();
    assert.deepEqual(result.structuredContent.data.anthropicCoverage,rest.meta.anthropicCoverage);
    for (const path of ['/','/costs?anthropicForecastConnection='+id]) {
      const response=await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200,path);
      const block=(await response.text()).match(/<dl[^>]*data-forecast-backtest-provider="anthropic"[^>]*>[\s\S]*?<\/dl>/)?.[0] ?? '';
      assert.match(block,/data-forecast-backtest-forecast="62"/,path);
      assert.match(block,/data-forecast-backtest-actual="60"/,path);
      assert.match(block,/data-forecast-backtest-absolute-error="2"/,path);
    }
    const reviseLastDay=async(at,completeness,amount)=>{
      await DB.batch([DB.prepare('UPDATE fixture_clock SET instant=?').bind(at),
        DB.prepare(`UPDATE cost_records SET completeness=?,reported_cost=?,source_revision=?,observed_at=?
          WHERE connection_id=? AND charge_period_start='2026-03-31T00:00:00.000Z'`).bind(completeness,amount,at,at,id)]);
    };
    await reviseLastDay('2026-04-01T09:10:00.000Z','partial',null);
    assert.equal((await forecast()).meta.anthropicCoverage.lastMonthBacktests,undefined);
    await reviseLastDay('2026-04-01T09:20:00.000Z','complete','0.25');
    assert.deepEqual((await forecast()).meta.anthropicCoverage.lastMonthBacktests,
      [{...expected,actual:usd('60.25'),absoluteError:usd('1.75')}]);
    await DB.prepare('UPDATE connections SET generation=generation+1 WHERE id=?').bind(id).run();
    assert.equal((await forecast()).meta.anthropicCoverage.lastMonthBacktests,undefined);
    assert.deepEqual(await checkpoint(),sample);
    assert.equal(await DB.prepare('SELECT COUNT(*) n FROM fixture_reads').first('n'),10);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
