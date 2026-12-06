import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { ContractLink, FixedContract } from '../src/lib/server/contracts.ts';
import * as forecast from '../src/lib/server/fixed-cost-forecast.ts';
import { anthropicAnalyticsCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import type { DashboardFilterState } from '../src/lib/dashboard-filters.ts';
import { loadOverviewScopedFixedCosts } from '../src/lib/server/overview-scoped-fixed-costs.ts';

const periodStart = '2028-02-01';
const periodEnd = '2028-03-01';
const money = (amount: string, currency = 'USD') => ({ amount, currency });

function contract(id: string, options: Partial<FixedContract> = {}): FixedContract {
  return {
    id, revision: 1, archivedAt: null, name: id, billingMode: 'connection', connectionId: 'payer',
    projectId: 'project', url: 'https://example.com/contracts/example', cadence: 'monthly',
    startsOn: '2028-01-31', endsOn: null, firstRenewalOn: '2028-01-31', amount: '10',
    currency: 'USD', taxTreatment: 'exempt', taxAmount: null, ...options
  };
}

function link(id: string, options: Partial<ContractLink> = {}): ContractLink {
  return {
    id: 'link-' + id, contractId: id, contractName: id, projectId: 'project', connectionId: 'payer',
    renewalOn: '2028-02-29', status: 'paid',
    sourceRecordKey: 'key-' + id, metricId: 'provider.invoice', amount: '10', currency: 'USD',
    sourceType: 'provider_api', observedAt: '2028-02-29T00:01:00.000Z', ...options
  };
}

const variable = {
  connectionId: 'payer', currency: 'USD', forecast: money('100.25'),
  scenarioRange: { low: money('87'), high: money('125') }
};

test('charges each contract once and distinguishes billed costs from planned payments in the UTC month', () => {
  const data = forecast.summarizeFixedCosts([
    contract('monthly'), contract('annual', {
      cadence: 'yearly', firstRenewalOn: '2028-02-02', amount: '120', taxTreatment: 'excluded', taxAmount: '12'
    }),
    contract('next-month', { firstRenewalOn: '2028-03-01' })
  ], [link('monthly')], periodStart, periodEnd);
  assert.deepEqual(data.rows.map(row => [row.contractId, row.renewalOn, row.state, row.payable, row.billed]),
    [['annual', '2028-02-02', 'scheduled', money('132'), null], ['monthly', '2028-02-29', 'billed', money('10'), money('10')]]);
  assert.equal(Object.hasOwn(data.rows[0]!, 'url'), false);
  assert.deepEqual(data.totals, [{ currency: 'USD', billed: money('10'), scheduled: money('132'), unresolved: 0 }]);
  assert.deepEqual(forecast.addFixedCosts(variable, data), {
    billed: money('10'), scheduled: money('132'), unresolved: 0, monthEndTotal: money('242.25'),
    scenarioRange: { low: money('229'), high: money('267') }
  });
});

test('keeps originally linked bills after archive, uses original currency, and isolates connections and manual-only contracts', () => {
  const data = forecast.summarizeFixedCosts([
    contract('other', { connectionId: 'other' }),
    contract('euro', { currency: 'EUR' }),
    contract('manual', { billingMode: 'manual', connectionId: null, amount: '16' })
  ], [link('archived', { status: 'paid' })], periodStart, periodEnd);
  assert.deepEqual(data.rows.map(row => [row.contractId,row.state]), [
    ['archived','billed'], ['euro','scheduled'], ['manual','scheduled'], ['other','scheduled']]);
  assert.deepEqual(forecast.addFixedCosts(variable, data)?.monthEndTotal, money('110.25'));
  assert.deepEqual(data.totals.map(total => [total.currency,total.scheduled.amount]), [['EUR','10'],['USD','26']]);
});

test('withholds a combined projection for revised charges, incomplete tax or truncated results', () => {
  const data = forecast.summarizeFixedCosts([
    contract('missing-tax', { taxTreatment: 'excluded' }),
    contract('correction'),
    contract('payer-gone', { connectionId: null }),
    contract('mismatch')
  ], [link('correction', { status: 'changed' }),link('mismatch', { amount: '10.01' })], periodStart, periodEnd);
  assert.deepEqual(data.rows.map(row => [row.contractId,row.state]), [
    ['correction','review'], ['mismatch','review'], ['missing-tax','unknown_tax'], ['payer-gone','payer_missing']]);
  assert.equal(forecast.addFixedCosts(variable,data)?.monthEndTotal,null);
  assert.equal(forecast.addFixedCosts(variable,data)?.unresolved,3);
  assert.equal(forecast.addFixedCosts(variable,{...data,truncated:true,rows:[]})?.monthEndTotal,null);
  assert.equal(forecast.addFixedCosts(variable,{...data,truncated:true,rows:[]})?.unresolved,null);
});

test('does not create a combined total without a variable forecast or introduce unrelated fee scopes', () => {
  const data = forecast.summarizeFixedCosts([contract('monthly')],[],periodStart,periodEnd);
  assert.equal(forecast.addFixedCosts({...variable, connectionId:'other'}, data),null);
  assert.equal(forecast.addFixedCosts({...variable, forecast:null, scenarioRange:null}, data)?.monthEndTotal,null);
  assert.deepEqual(forecast.addFixedCosts({...variable, forecast:null, scenarioRange:null}, data)?.scheduled,money('10'));
});


function fixedCostDb() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  function prepare(query: string) {
    return {bind(...args: SQLInputValue[]) {
      return {all: async () => ({results:sql.prepare(query).all(...args)})};
    }};
  }
  const db = {prepare,batch: (statements: {all(): Promise<unknown>}[]) =>
    Promise.all(statements.map(statement=>statement.all()))} as unknown as D1Database;
  sql.exec(`INSERT INTO projects VALUES ('project','Selected project'),('other_project','Other project');
    INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
      ('payer','cloudflare','Selected payer','connected','2028-01-01',0),
      ('other','cloudflare','Other payer','connected','2028-01-01',0)`);
  const insert = sql.prepare(`INSERT INTO fixed_contracts(id,name,billing_mode,connection_id,project_id,cadence,starts_on,ends_on,
    first_renewal_on,amount,currency,tax_treatment,archived_at)
    VALUES (?1,?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'exempt',?11)`);
  function save(id:string, options: Partial<FixedContract> = {}) {
    const row = contract(id,options);
    insert.run(id,row.billingMode,row.connectionId,row.projectId,row.cadence,row.startsOn,row.endsOn,row.firstRenewalOn,
      row.amount,row.currency,row.archivedAt);
  }
  function record(id:string, { connectionId='payer',currency='USD',amount='10',renewalOn='2028-02-29' } = {}) {
    sql.prepare(`INSERT INTO contract_charge_links(id,contract_id,renewal_on,connection_id,source_record_key,provider_id,
      charge_key,snapshot,observed_at,linked_at)
      VALUES (?1,?2,?3,?4,?1,'cloudflare',?1,?5,'2028-02-29T00:00:00.000Z','2028-02-29T00:00:00.000Z')`)
      .run('link-'+id,id,renewalOn,connectionId,JSON.stringify({sourceType:'manual_invoice',amount,currency,
        metricId:'cloudflare.fixed_invoice_fee',generation:0}));
  }
  return {sql,db,save,record,[Symbol.dispose]:()=>sql.close()};
}

test('scoped fixed costs apply the payer, directly assigned project and native currency before the active cap',async()=>{
  using f = fixedCostDb();
  for (let index=0; index<250; index++) {
    const exclusion = index % 3;
    f.save('first-'+index,exclusion===0 ? {connectionId:'other'} :
      exclusion===1 ? {projectId:'other_project'} : {currency:'EUR'});
  }
  f.save('selected',{amount:'7.25'});
  f.save('manual',{billingMode:'manual',connectionId:null,amount:'3.5'});
  const now = new Date('2028-02-04T12:00:00.000Z');
  const selected = await forecast.loadFixedCostForecast(f.db,now,{connectionId:'payer',projectId:'project',currency:'USD'});
  assert.deepEqual(selected.rows.map(row=>row.contractId),['selected']);
  assert.deepEqual(selected.totals.map(total=>total.scheduled),[money('7.25')]);
  const project = await forecast.loadFixedCostForecast(f.db,now,{projectId:'project',currency:'USD'});
  assert.ok(project.rows.some(row=>row.contractId==='manual' && row.payable?.amount==='3.5'));
  assert.ok(!project.rows.some(row=>row.projectId!=='project' || row.quoted.currency!=='USD'));
});

test('scoped fixed costs flag a current conflicting link and retain archived native invoice evidence',async()=>{
  using f = fixedCostDb();
  f.save('current-conflict',{firstRenewalOn:'2028-03-01',amount:'9'});
  f.record('current-conflict',{connectionId:'other',currency:'EUR',amount:'9'});
  f.save('archived-match',{archivedAt:'2028-02-28T00:00:00.000Z',connectionId:'other',currency:'EUR'});
  f.record('archived-match',{amount:'13.5'});
  f.save('archived-other',{archivedAt:'2028-02-28T00:00:00.000Z'});
  f.record('archived-other',{connectionId:'other',currency:'EUR',amount:'12'});
  const report = await forecast.loadFixedCostForecast(f.db,new Date('2028-02-10T10:00:00.000Z'),{
    connectionId:'payer',projectId:'project',currency:'USD'
  });
  assert.deepEqual(report.rows.map(row=>[row.contractId,row.connectionId,row.state,row.quoted.currency,row.billed]),[
    ['archived-match','payer','billed','USD',money('13.5')],['current-conflict','payer','review','USD',null]
  ]);
  assert.deepEqual(report.totals,[{currency:'USD',scheduled:money('0'),billed:money('13.5'),unresolved:1,
    recordedInvoiceBilled:money('13.5')}]);
});

test('scoped fixed costs withhold partial totals if an oversized selected set exceeds the candidate cap',async()=>{
  using f = fixedCostDb();
  for (let index=0; index<251; index++) f.save('selected-'+index);
  const report = await forecast.loadFixedCostForecast(f.db,new Date('2028-02-10T10:00:00.000Z'),{connectionId:'payer'});
  assert.equal(report.truncated,true);
  assert.deepEqual(report.totals,[]);
});


test('scoped Overview fixed costs use the full current UTC month and directly assigned project contracts',async()=>{
  using f = fixedCostDb();
  f.save('manual',{billingMode:'manual',connectionId:null,amount:'7.25'});
  f.save('attached',{amount:'4'});
  const base: DashboardFilterState = {active:true,invalid:false,sections:[],
    filters:{project:'project',section:'billing',currency:'USD',from:periodStart,to:'2028-02-29'},
    projects:[{id:'project',name:'Selected project'}],accounts:[{id:'payer',label:'Selected account',providerId:'cloudflare'}]};
  const now = new Date('2028-02-28T23:59:59.999Z');
  const read = (filters: DashboardFilterState['filters'],authenticated = true) =>
    loadOverviewScopedFixedCosts(f.db,{...base,filters},{now,authenticated});
  const report = await read(base.filters);
  assert.equal(report?.state,'ready');
  assert.deepEqual([report?.periodStart,report?.periodEnd,report?.timeZone],[periodStart,periodEnd,'UTC']);
  assert.equal(report?.connection,null);
  assert.deepEqual(report?.rows.map(row=>row.contractId),['attached','manual']);
  assert.deepEqual(report?.totals,[{currency:'USD',scheduled:money('11.25'),billed:money('0'),unresolved:0}]);
  const exact = await read({...base.filters,connection:'payer'});
  assert.deepEqual(exact?.rows.map(row=>row.contractId),['attached']);
  assert.deepEqual(Object.keys(exact?.rows[0] ?? {}).sort(),
    ['billed','connectionId','contractId','contractName','payable','renewalOn','state']);
  assert.equal((await read({...base.filters,from:undefined,to:undefined}))?.state,'ready');
  assert.equal((await read({...base.filters,to:'2028-02-28'}))?.state,'unsupported_period');
  assert.equal((await read({...base.filters,to:undefined}))?.state,'unsupported_period');
  assert.equal((await read({...base.filters,section:'usage'}))?.state,'unsupported_scope');
  assert.equal(await read(base.filters,false),null);

  // A selected active term with no confirmed tax or match does not create a zero payable figure.
  f.sql.exec("UPDATE fixed_contracts SET tax_treatment='unknown' WHERE id='attached'");
  const review = await read({...base.filters,connection:'payer'});
  assert.deepEqual(review?.totals,[{currency:'USD',scheduled:null,billed:null,unresolved:1}]);
  assert.deepEqual(review?.rows.map(row=>[row.state,row.payable,row.billed]),[['unknown_tax',null,null]]);
});


const scopedPeriod = {timeZone:'UTC',periodStart,periodEnd};
const scopedUsage = {...variable,providerId:'anthropic',method:'utc_daily_usage_run_rate',
  metricId:'anthropic.daily_cost',sourceRef:anthropicAnalyticsCostRef,forecast:money('10'),
  scenarioRange:{low:money('8'),high:money('12')}} as const;

test('scoped combined forecast withholds only the combined projection for a conflicting residual link',async()=>{
  using f = fixedCostDb();
  f.sql.exec("UPDATE connections SET provider_id='anthropic' WHERE id='payer'");
  f.save('orphan',{firstRenewalOn:'2028-02-04',amount:'3'});
  f.record('orphan',{renewalOn:'2028-02-23',connectionId:'other',currency:'EUR',amount:'777'});
  const combined = await forecast.loadScopedForecastFixedCosts(f.db,scopedUsage,scopedPeriod);
  assert.deepEqual(combined,{billed:money('0'),scheduled:money('3'),unresolved:1,monthEndTotal:null,scenarioRange:null});
  assert.deepEqual(scopedUsage.forecast,money('10'));

  f.sql.exec("UPDATE contract_charge_links SET unlinked_at='2028-02-24T00:00:00.000Z' WHERE contract_id='orphan'");
  const eligible = await forecast.loadScopedForecastFixedCosts(f.db,scopedUsage,scopedPeriod);
  assert.deepEqual(eligible,{billed:money('0'),scheduled:money('3'),unresolved:0,monthEndTotal:money('13'),
    scenarioRange:{low:money('11'),high:money('15')}});
});

test('scoped combined forecast withholds totals when active fixed-cost candidates overflow',async()=>{
  using f = fixedCostDb();
  f.sql.exec("UPDATE connections SET provider_id='anthropic' WHERE id='payer'");
  for (let index=0; index<251; index++) f.save('selected-'+index);
  assert.deepEqual(await forecast.loadScopedForecastFixedCosts(f.db,scopedUsage,scopedPeriod),{
    billed:null,scheduled:null,unresolved:null,monthEndTotal:null,scenarioRange:null
  });
});
