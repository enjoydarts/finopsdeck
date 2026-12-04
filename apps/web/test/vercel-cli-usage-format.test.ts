import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVercelCliUsage } from '../src/lib/server/vercel-cli-usage-format.ts';

const report = {
  period: {from:'2026-11-01T00:00:00-07:00', to:'2026-12-01T00:00:00-08:00'},
  context:'Example Team', costUnit:'USD', totals:{cost:0}, services:[]
};
const service = {name:'Compute', product:'compute', quantity:0, cost:0, included:true, category:'usage'};
const group = {name:'(unattributed)', services:[service], totals:{cost:1.25}};

function ready(value:unknown) {
  const result = parseVercelCliUsage(typeof value === 'string' ? value : JSON.stringify(value));
  assert.equal(result.state, 'ready');
  return result.dataset;
}

function invalid(value:unknown, code:string, path?:string) {
  const result = parseVercelCliUsage(typeof value === 'string' ? value : JSON.stringify(value));
  assert.deepEqual(result,{state:'invalid',issue:path ? {code,path} : {code}});
}

test('preserves reported totals, exact native quantities and costs, absent fields and zeros', () => {
  const source = JSON.stringify({...report, totals:{cost:0.30000000000000004},
    services:[{...service,cost:-0.1,unit:'GB·hours / 1M',quantity:12345},{...service,included:false}]})
    .replace('12345','9.007199254740993000001e15');
  const dataset = ready(source);
  assert.equal(dataset.from,'2026-11-01T07:00:00.000Z');
  assert.equal(dataset.to,'2026-12-01T08:00:00.000Z');
  assert.equal(dataset.context,'Example Team');
  assert.equal(dataset.costUnit,'USD');
  assert.equal(dataset.totalCost,'0.30000000000000004');
  assert.deepEqual(dataset.services, [
    {name:'Compute',product:'compute',quantity:'0',unit:null,cost:'0',included:false,category:'usage'},
    {name:'Compute',product:'compute',quantity:'9007199254740993.000001',unit:'GB·hours / 1M',cost:'-0.1',included:true,category:'usage'}
  ]);
  assert.deepEqual([dataset.creditBalance,dataset.breakdown,dataset.groupBy],[null,null,null]);
});

test('retains MIUs, credit balance and grouped detail independently from summary', () => {
  const costUnit = 'managed_infrastructure_units';
  const ledger = {currency:costUnit,allocated:13.5,used:13.5,remaining:0};
  const grouped = {...report,costUnit,creditBalance:ledger,services:[{...service,category:'subscription'}],
    groupBy:{dimension:'project',data:[group]}};
  const dataset = ready(grouped);
  assert.equal(dataset.totalCost,'0');
  assert.equal(dataset.services[0]?.category,'subscription');
  assert.deepEqual(dataset.creditBalance,{cadence:null,currency:costUnit,allocated:'13.5',used:'13.5',remaining:'0'});
  assert.deepEqual(dataset.groupBy,{dimension:'project',data:[{name:'(unattributed)',totalCost:'1.25',
    services:[{...service,cost:'0',quantity:'0',unit:null}]}]});
  assert.equal(ready({...grouped,creditBalance:{...ledger,cadence:'semi_annual'}}).creditBalance?.cadence,'semi_annual');
  assert.equal(ready({...grouped,groupBy:{dimension:'region',data:[]}}).groupBy?.data.length,0);
});

test('recognizes official day, ISO week, month and missing-time keys', () => {
  for (const [period,periodKey] of [['daily','2024-02-29'],['weekly','2026-W53'],['monthly','2026-11'],['weekly','Unknown']]) {
    const entry = {periodKey,services:[service],totals:{cost:0}};
    assert.equal(ready({...report,breakdown:{period,data:[entry]}}).breakdown?.data[0]?.name,periodKey);
  }
  for (const [period,periodKey] of [['daily','2025-02-29'],['weekly','2026-W54'],['monthly','2026-13']]) {
    invalid({...report,breakdown:{period,data:[{periodKey,services:[],totals:{cost:0}}]}},'detail','breakdown.data[0].periodKey');
  }
});

test('equivalent JSON and array order give the same archive representation', () => {
  const services = [service,{...service,product:'other'}];
  const data = [{...group,name:'z',services},{...group,name:'a',services}];
  const a = ready({...report,services,groupBy:{dimension:'region',data}});
  const b = ready({...report,period:{...report.period,from:'2026-11-01T07:00:00.000Z'},
    services:services.toReversed(),groupBy:{dimension:'region',data:data.toReversed().map(v=>({...v,services:v.services.toReversed()}))}});
  assert.equal(JSON.stringify(a),JSON.stringify(b));
});

test('rejects duplicate keys, malformed or mixed shapes and private extra fields with safe paths', () => {
  invalid(JSON.stringify(report).replace('"cost":0','"cost":0,"\\u0063ost":1'),'json');
  invalid('{"token":"private-value"','json');
  invalid({...report,'private-input-secret':'private-value'},'schema');
  invalid({...report,services:[{...service,'private-name':'secret'}]},'schema','services[0]');
  invalid({...report,services:[{...service,quantity:'0'}]},'schema','services[0].quantity');
  invalid({...report,services:[{...service,cost:null}]},'schema','services[0].cost');
  invalid({...report,services:[{...service,included:0}]},'schema','services[0].included');
  invalid({...report,services:[{...service,unit:null}]},'schema','services[0].unit');
  invalid({...report,services:[{...service,category:'other'}]},'schema','services[0].category');
  invalid({...report,totals:{}},'schema','totals.cost');
  invalid({...report,costUnit:'EUR'},'schema','costUnit');
  invalid({...report,creditBalance:{currency:'USD',used:0,allocated:0}},'schema','creditBalance.remaining');
  invalid({...report,creditBalance:{currency:'EUR',used:0,allocated:0,remaining:0}},'schema','creditBalance.currency');
  invalid({...report,creditBalance:{currency:'USD',cadence:'daily',used:0,allocated:0,remaining:0}},'schema','creditBalance.cadence');
  invalid({...report,groupBy:{dimension:'user',data:[]}},'schema','groupBy.dimension');
  invalid({...report,breakdown:{period:'weekly',data:[]},groupBy:{dimension:'project',data:[]}},'detail','groupBy');
  invalid({...report,groupBy:{dimension:'project',data:[group,group]}},'detail','groupBy.data[1].name');
  invalid({...report,services:[service,service]},'schema','services[1].product');
});

test('requires ordered real calendar instants with a zone and retains submillisecond differences', () => {
  for (const from of ['2026-11-01','2026-11-01T00:00:00','2026-02-30T00:00:00Z','2026-11-01T00:00:00+00:60']) {
    invalid({...report,period:{...report.period,from}},'period','period.from');
  }
  invalid({...report,period:{...report.period,to:'2026-11-01T07:00:00Z'}},'period','period.to');
  const dataset = ready({...report,period:{from:'2026-11-01T09:00:00.000000101+09:00',to:'2026-11-01T00:00:00.000000102Z'}});
  assert.equal(dataset.from,'2026-11-01T00:00:00.000000101Z');
  assert.equal(dataset.to,'2026-11-01T00:00:00.000000102Z');
});

test('enforces UTF-8 bytes, aggregate row counts, text length and decimal bounds', () => {
  const base = JSON.stringify(report);
  assert.equal(ready(base.padEnd(131072)).totalCost,'0');
  invalid(base.padEnd(131073),'limit');
  invalid(JSON.stringify({...report,context:'é'.repeat(65536)}),'limit');
  invalid({...report,context:'x'.repeat(257)},'limit','context');
  invalid(base.replace('"cost":0','"cost":1e101'),'limit','totals.cost');
  invalid(base.replace('"cost":0','"cost":' + '1'.repeat(129)),'limit','totals.cost');
  const services = Array.from({length:598},(_,i)=>({...service,product:String(i)}));
  const source = {...report,services,groupBy:{dimension:'project',data:[group]}};
  assert.equal(ready(source).services.length,598);
  invalid({...source,services:[...services,{...service,product:'extra'}]},'limit','groupBy.data[0].services');
});
