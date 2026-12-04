import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync,type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import {
  loadOpenRouterCatalogPrices, readOpenRouterCatalogQuote, refreshOpenRouterCatalogPrice,
  runOpenRouterCatalogMonitor, setOpenRouterCatalogMonitor
} from '../src/lib/server/openrouter-catalog-prices.ts';

const model = 'openai/example';
const pricing = {prompt:'0.000000000000000001',completion:'0'};

test('OpenRouter catalog prices preserve exact published token rates and avoid passing credentials',async()=>{
  const quote=await readOpenRouterCatalogQuote(model,async(input,init)=>{
    assert.equal(String(input),'https://openrouter.ai/api/v1/model/openai/example');
    assert.equal(init?.method,'GET');
    assert.equal(init?.redirect,'manual');
    assert.equal(new Headers(init?.headers).has('authorization'),false);
    return Response.json({data:{id:model,canonical_slug:'openai/example-20261201',pricing,created:1796083200}});
  });
  assert.deepEqual(quote,{model,version:'openai/example-20261201',prompt:pricing.prompt,completion:'0'});
});

test('OpenRouter catalog prices fail closed on redirects, versionless data, omissions and unsupported rates',async()=>{
  for(const response of [
    new Response(null,{status:302,headers:{location:'https://other.example'}}),
    new Response(null,{status:429,headers:{'retry-after':'60'}}),
    Response.json({data:{id:model,pricing}}),
    Response.json({data:{id:'another/model',canonical_slug:model,pricing}}),
    Response.json({data:{id:model,canonical_slug:model,pricing:{...pricing,prompt:'-1'}}}),
    Response.json({data:{id:model,canonical_slug:model,pricing:{...pricing,prompt:'0.0000000000001e-100'}}}),
    Response.json({data:{id:model,canonical_slug:model,pricing:{prompt:'0'}}}),
    new Response('{"data":{"id":"openai/example","canonical_slug":"openai/example","pricing":{"prompt":"0","prompt":"5","completion":"0"}}}',
      {headers:{'content-type':'application/json'}})
  ]) await assert.rejects(readOpenRouterCatalogQuote(model,async()=>response));
  await assert.rejects(readOpenRouterCatalogQuote('openai/../private',async()=>assert.fail('must not fetch the invalid URL')));
});

function catalogDatabase(sql: DatabaseSync): D1Database {
  for (const file of ['0092_openrouter_catalog_prices', '0093_openrouter_catalog_monitor']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+file+'.sql',import.meta.url),'utf8'));
  }
  const prepare=(query:string,args:SQLInputValue[] = [])=>({
    bind:(...values:SQLInputValue[])=>prepare(query,values),
    first:async()=>sql.prepare(query).get(...args) ?? null,
    all:async()=>({results:sql.prepare(query).all(...args)}),
    run:async()=>({meta:{changes:Number(sql.prepare(query).run(...args).changes)}})
  });
  const fixture = {prepare,batch:async (statements: Array<ReturnType<typeof prepare>>)=>Promise.all(statements.map(s=>s.run()))};
  return fixture as unknown as D1Database;
}

test('OpenRouter catalog retains previous prices only for the same model version and throttles parallel reads',async()=>{
  using sql = new DatabaseSync(':memory:');
  const db=catalogDatabase(sql);
  let now = Date.parse('2026-12-03T18:00:00.000Z');
  let calls = 0;
  let prompt = '0.00000125';
  let version = model;
  let unlock = () => {};
  const pause = new Promise<void>(resolve=>{unlock=resolve;});
  const update = () => refreshOpenRouterCatalogPrice(db,model,async()=>{
    calls++;
    if (calls===1) await pause;
    return Response.json({data:{id:model,canonical_slug:version,pricing:{prompt,completion:'0.000002'}}});
  },()=>new Date(now));
  const first=update();
  assert.equal(await update(),'limited');
  unlock();
  assert.equal(await first,'saved');
  assert.equal(calls,1);
  assert.equal((await loadOpenRouterCatalogPrices(db))[0]?.prior,null);
  prompt='0.000001000000000001';
  now+=60_000;
  assert.equal(await update(),'saved');
  const [changed]=await loadOpenRouterCatalogPrices(db);
  assert.deepEqual(changed?.change,{prompt:'-0.249999999999',completion:'0'});
  assert.equal(changed?.prior?.prompt,'1.25');
  now+=60_000;
  assert.equal(await update(),'saved');
  assert.deepEqual((await loadOpenRouterCatalogPrices(db))[0]?.prior,changed?.prior);
  now+=60_000;
  version='openai/example-20261204';
  assert.equal(await update(),'saved');
  assert.equal((await loadOpenRouterCatalogPrices(db))[0]?.change,null);

  now+=60_000;
  const retry = now+5*60_000;
  const notReady = new Response(null,{status:429,headers:{'retry-after':new Date(retry).toUTCString()}});
  assert.equal(await refreshOpenRouterCatalogPrice(db,model,async()=>notReady,()=>new Date(now)),'unavailable');
  const beforeRetry = await loadOpenRouterCatalogPrices(db);
  now=retry-1000;
  assert.equal(await update(),'limited');
  assert.deepEqual(await loadOpenRouterCatalogPrices(db),beforeRetry);
  now=retry;
  assert.equal(await update(),'saved');
});

test('OpenRouter monitor is opt-in, spreads due models across slots and preserves evidence when paused', async()=>{
  using sql = new DatabaseSync(':memory:');
  const db = catalogDatabase(sql);
  let now = Date.parse('2026-12-04T00:00:00.000Z');
  const clock = () => new Date(now);
  const secondModel = 'openai/second';
  let price = '0.000001';
  let calls = 0;
  const fixture: typeof fetch = async input => {
    calls++;
    const id = new URL(String(input)).pathname.split('/').slice(-2).join('/');
    return Response.json({data:{id,canonical_slug:id,pricing:{prompt:price,completion:'0'}}});
  };
  assert.equal(await setOpenRouterCatalogMonitor(db,model,true,now),false);
  assert.equal(await refreshOpenRouterCatalogPrice(db,model,fixture,clock),'saved');
  now += 60_000;
  assert.equal(await refreshOpenRouterCatalogPrice(db,secondModel,fixture,clock),'saved');
  now += 60_000;
  assert.equal(await runOpenRouterCatalogMonitor(db,fixture,clock),false);
  assert.equal(await setOpenRouterCatalogMonitor(db,model,true,now),true);
  now += 60_000;
  assert.equal(await setOpenRouterCatalogMonitor(db,secondModel,true,now),true);
  price='0.000002';
  const results = await Promise.all([runOpenRouterCatalogMonitor(db,fixture,clock),runOpenRouterCatalogMonitor(db,fixture,clock)]);
  assert.deepEqual(results.toSorted(),[false,true]);
  assert.equal(calls,3);
  const [first,second] = await loadOpenRouterCatalogPrices(db);
  assert.equal(first?.change?.prompt,'1');
  assert.equal(first?.monitorDue,now+86_400_000);
  assert.equal(second?.change,null);

  now += 1_800_000;
  const failed = new Response(null,{status:503});
  assert.equal(await runOpenRouterCatalogMonitor(db,async()=>failed,clock),true);
  const [,failedModel] = await loadOpenRouterCatalogPrices(db);
  assert.equal(failedModel?.monitorError,true);
  assert.deepEqual(failedModel?.current,second?.current);

  now += 86_400_000;
  const pausedFetcher: typeof fetch = async input => {
    assert.equal(await setOpenRouterCatalogMonitor(db,model,false,now),true);
    return fixture(input);
  };
  assert.equal(await runOpenRouterCatalogMonitor(db,pausedFetcher,clock),true);
  const [paused] = await loadOpenRouterCatalogPrices(db);
  assert.equal(paused?.monitorDue,null);
  assert.deepEqual(paused?.current,first?.current);
});
