import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OpenAiCostBreakdown, OpenAiCostDay } from '../../../packages/providers/openai/cost-breakdown.ts';
import { addDecimal } from '../../../packages/pricing/src/decimal.ts';
import { compareOpenAiGroupedCosts } from '../src/lib/server/openai-grouped-cost-comparison.ts';

type Charge = OpenAiCostDay['groups'][number];
const item = (name: string | null, amount: string, metadata: Pick<Charge,'model'|'tokenType'> = {}):Charge =>
  ({name,amount,quantity:null,quantityUnit:null,...metadata});
const day = (n:number) => new Date(Date.UTC(2026,10,n)).toISOString().slice(0,10);
const currency = (code:string,total:string|null,groups:Charge[],status:OpenAiCostDay['status']='matched'):OpenAiCostDay => ({
  currency:code,total,groups,groupedTotal:groups.length ? groups.reduce((sum,g)=>addDecimal(sum,g.amount),'0') : null,
  difference:status === 'matched' ? '0' : null,status
});

function report(rows:OpenAiCostDay[][]):OpenAiCostBreakdown {
  return {from:day(1),to:day(rows.length),grouping:'line_item',readAt:'2026-12-01T00:00:00.000Z',breakdownError:null,
    days:rows.map((currencies,index)=>({day:day(index+1),currencies}))};
}

test('attributes signed exact daily changes in a single native currency and keeps unpaired, unnamed or changed-scope costs in the residual',()=>{
  const old = [item('Tokens','9007199254740993.02',{model:'m1',tokenType:'input'}),item('Adjustment','-3'),item('Previous','4'),
    item('Changed model','5',{model:'m1'}),item(null,'2'),item('Zero','0')];
  const recent = [item('Tokens','9007199254740993.03',{model:'m1',tokenType:'input'}),item('Adjustment','-1'),item('Current','7'),
    item('Changed model','6',{model:'m2'}),item(null,'5'),item('Zero','0')];
  const actual=compareOpenAiGroupedCosts(report([
    [currency('USD','9007199254741001.02',old),currency('EUR','0',[item('zero','0')])],
    [currency('USD','9007199254741010.03',recent),currency('EUR','0',[item('zero','0')])]
  ]),1);
  assert.deepEqual([actual.state,actual.previous,actual.current],['ready',{from:day(1),to:day(1)},{from:day(2),to:day(2)}]);
  assert.deepEqual(actual.series.map(({currency,delta,matched,other,residual,groups})=>
    [currency,delta,matched,other,residual,groups.map(({name,delta})=>[name,delta])]),[
    ['EUR','0',1,null,'0',[['zero','0']]],
    ['USD','9.01',3,null,'7',[['Adjustment','2'],['Tokens','0.01'],['Zero','0']]]
  ]);
});

test('splits only the trailing 14 UTC dates for two 7-day periods and withholds subsets that lack a row on any date',()=>{
  const data = Array.from({length:15},(_,i) => {
    const group = i < 8 ? [item('Stable','2'),item('Late','1')] : [item('Stable','3'),item('Late','2')];
    if (i === 7) group[1] = item(null,'1');
    return [currency('USD',i < 8 ? '3' : '5',group)];
  });
  const source=report(data);
  const result=compareOpenAiGroupedCosts(source,7);
  assert.deepEqual([result.previous,result.current],[{from:day(2),to:day(8)},{from:day(9),to:day(15)}]);
  assert.deepEqual(result.series[0],{currency:'USD',previous:'21',current:'35',delta:'14',detailState:'matched',matched:1,
    groups:[{name:'Stable',previous:'14',current:'21',delta:'7'}],other:null,residual:'7'});

  data[4]![0]!.status='different';
  const unreconciled=compareOpenAiGroupedCosts(source,7).series[0]!;
  assert.deepEqual([unreconciled.detailState,unreconciled.groups,unreconciled.delta,unreconciled.residual],['unreconciled',[],'14','14']);
  data[4]![0]!.total=null;
  const incomplete=compareOpenAiGroupedCosts(source,7).series[0]!;
  assert.deepEqual([incomplete.detailState,incomplete.groups,incomplete.previous,incomplete.current,incomplete.delta,incomplete.residual],
    ['incomplete_totals',[],null,'35',null,null]);
});

test('separates contributors after the top 20 from unattributed cost and preserves exact reconciliation',()=>{
  const baseline=Array.from({length:22},(_,i)=>item('group-'+i,'0'));
  const current=Array.from({length:22},(_,i)=>item('group-'+i,String(i+1)));
  const comparison=compareOpenAiGroupedCosts(report([
    [currency('USD','0',baseline)],[currency('USD','254',[...current,item(null,'1')])]
  ]),1).series[0]!;
  assert.deepEqual([comparison.groups.length,comparison.groups[0]?.delta,comparison.other,comparison.residual],
    [20,'22','3','1']);
  const shown=comparison.groups.reduce((sum,group)=>addDecimal(sum,group.delta),'0');
  assert.equal(addDecimal(addDecimal(shown,comparison.other!),comparison.residual!),comparison.delta);
});

test('compares two 14-day intervals at the 31-day report limit across a UTC month boundary',()=>{
  const rows = Array.from({length:31},(_,i)=>[currency('USD','1',[item('stable','1')])]);
  const result=compareOpenAiGroupedCosts(report(rows),14);
  assert.deepEqual([result.previous,result.current],[{from:day(4),to:day(17)},{from:day(18),to:'2026-12-01'}]);
  assert.deepEqual(result.series[0],{currency:'USD',previous:'14',current:'14',delta:'0',detailState:'matched',matched:1,
    groups:[{name:'stable',previous:'14',current:'14',delta:'0'}],other:null,residual:'0'});
});

test('returns explicit empty and bounded states for short or unusually multi-currency date ranges',()=>{
  const insufficient=compareOpenAiGroupedCosts(report([[]]),1);
  assert.deepEqual(insufficient,{state:'insufficient_range',days:1,previous:null,current:null,series:[]});
  const empty=compareOpenAiGroupedCosts(report([[],[]]),1);
  assert.deepEqual([empty.state,empty.series],['ready',[]]);
  const codes=Intl.supportedValuesOf('currency').slice(0,17);
  const totals=codes.map(code=>currency(code,'0',[item('Explicit zero','0')]));
  const overflow=compareOpenAiGroupedCosts(report([totals.slice(0,16),totals.slice(16)]),1);
  assert.deepEqual([overflow.state,overflow.series],['too_many',[]]);
});
