import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import {loadCloudflareNativeCycleForecast,projectCloudflareNativeCycle as project,
  saveCloudflareNativeCycle} from '../src/lib/server/cloudflare-native-cycle-forecast.ts';
const payer='a'.repeat(64),digest='b'.repeat(64);
const checkedAt='2026-12-19T06:20:00.000Z', through='2026-12-19T00:00:00.000Z';
const common={connection:{id:'cf',label:'Cloudflare'},checkedAt,payerKey:payer};
const term={...common,state:'ready' as const,subscriptionScope:digest,subscriptionCount:1,
  periodStart:'2026-12-15T12:00:00.000Z',periodEnd:'2027-01-15T12:00:00.000Z',
  opening:{through:'2026-12-16T00:00:00.000Z',amounts:[{currency:'USD',amount:'0.25'}]}};
const receipts=['2026-12-16','2026-12-17','2026-12-18'].map((date,index)=>({
  date,currency:'USD',amount:String(index+1),billingPeriodStart:term.periodStart,subscriptionScope:digest,receiptState:'comparable' as const
}));
const known={billingAccountKey:payer,currencies:['USD'],rows:receipts,subscriptionScopeUnavailableCurrencies:[],misalignedCurrencies:[]};

test('uses exact reported boundaries and verified opening charges for a native cycle',()=>{
  assert.equal(typeof project,'function');
  const result=project(term,through,known);
  assert.equal(result.state,'ready');
  assert.equal(result.periodStart,term.periodStart);
  assert.equal(result.periodEnd,term.periodEnd);
  assert.equal(result.expectedThrough,through);
  assert.deepEqual(result.rows,[{
    currency:'USD',observedDays:3,observed:{currency:'USD',amount:'6.25'},forecast:{currency:'USD',amount:'61.25'},
    scenarioRange:{low:{currency:'USD',amount:'33.75'},high:{currency:'USD',amount:'88.75'}},reason:'projected'
  }]);
  assert.doesNotMatch(JSON.stringify(result),new RegExp(payer+'|'+digest));
});

test('keeps missing and conflicting native charge evidence separate from an observed zero',()=>{
  assert.equal(project({...term,opening:null},through,known).rows[0]?.reason,'incomplete_history');
  const zeros={...known,rows:receipts.map(row=>({...row,amount:'0'}))};
  const zeroOpening={...term,opening:{...term.opening,amounts:[{currency:'USD',amount:'0'}]}};
  assert.equal(project(zeroOpening,through,zeros).rows[0]?.forecast?.amount,'0');
  for (const [reading,reason] of [
    [{...known,rows:receipts.slice(1)},'incomplete_history'],
    [{...known,rows:[{...receipts[0]!,subscriptionScope:'c'.repeat(64)},...receipts.slice(1)]},'subscription_unconfirmed'],
    [{...known,billingAccountKey:'d'.repeat(64)},'subscription_unconfirmed'],
    [{...known,rows:[{...receipts[0]!,receiptState:'adjustment' as const},...receipts.slice(1)]},'adjustments_present']
  ] as const) {
    const row=project(term,through,reading).rows[0];
    assert.equal(row?.forecast,null);
    assert.equal(row?.reason,reason);
  }
});

test('only the same credential generation can write or load a current native cycle',async()=>{
  using sqlite=new DatabaseSync(':memory:');
  const directory=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const filename of readdirSync(directory).filter(file=>/^\d{4}.*\.sql$/.test(file)).sort()) {
    sqlite.exec(readFileSync(new URL(filename,directory),'utf8'));
  }
  const db={prepare(query:string){return {bind(...args:SQLInputValue[]){
    const statement=sqlite.prepare(query);
    return {run:()=>({meta:statement.run(...args)}),first:()=>statement.get(...args) ?? null,
      all:()=>({results:statement.all(...args)})};
  }};}} as unknown as D1Database;
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('cf','cloudflare','Cloudflare','connected','2026-12-01',0);
    INSERT INTO credentials(connection_id,encrypted) VALUES('cf','opaque-fixture');`);
  const grant={generation:0,encrypted:'opaque-fixture'};
  const verified={state:'ready' as const,periodStart:term.periodStart,periodEnd:term.periodEnd,
    opening:term.opening,subscriptionIds:['SUBSCRIPTION-A']};
  const save=(current=grant)=>saveCloudflareNativeCycle(db,'cf',current,'a'.repeat(32),verified,checkedAt);
  assert.equal(await save(),true);
  assert.equal(await save(),false);
  const cached=await loadCloudflareNativeCycleForecast(db,new Date(checkedAt),'cf',grant);
  assert.equal(cached?.periodStart,term.periodStart);
  assert.equal(cached.state,'waiting_for_history');
  assert.doesNotMatch(JSON.stringify(cached),/SUBSCRIPTION-A|opaque-fixture/);
  assert.equal((await loadCloudflareNativeCycleForecast(db,new Date(term.periodEnd),'cf'))?.state,'unconfirmed_period');

  const oversized={...verified,opening:{through:term.opening.through,
    amounts:Intl.supportedValuesOf('currency').slice(0,100).map(currency=>({currency,amount:'9'.repeat(220)}))}};
  const later='2026-12-19T06:21:00.000Z';
  assert.equal(await saveCloudflareNativeCycle(db,'cf',grant,'a'.repeat(32),oversized,later),true);
  const parsed=JSON.parse(String(sqlite.prepare('SELECT evidence FROM cloudflare_native_cycle').get()?.evidence));
  assert.equal(parsed.periodEnd,term.periodEnd);
  assert.equal(parsed.opening,null);

  sqlite.exec("UPDATE connections SET generation=1 WHERE id='cf'; UPDATE credentials SET encrypted='new-opaque-fixture' WHERE connection_id='cf'");
  assert.equal(await save(),false);
  assert.equal(await loadCloudflareNativeCycleForecast(db,new Date(checkedAt),'cf'),null);
  assert.equal(await save({generation:1,encrypted:'new-opaque-fixture'}),true);
  assert.equal(await loadCloudflareNativeCycleForecast(db,new Date(checkedAt),'cf',grant),null);
});

test('a positive opening total with an adjustment remains observed and does not train a projection',()=>{
  const result=project({...term,opening:{...term.opening,amounts:[{
    currency:'USD',amount:'0.25',adjustment:true
  }]}},through,known);
  assert.deepEqual(result.rows[0]?.observed,{currency:'USD',amount:'6.25'});
  assert.equal(result.rows[0]?.forecast,null);
  assert.equal(result.rows[0]?.reason,'adjustments_present');
});
