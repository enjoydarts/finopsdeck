import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {nameSiloOrders,nameSiloCredits,nameSiloDomains,nameSiloBalance,nameSiloPortfolios} from '../namesilo/data.ts'

const day='2026-07-02'
const wire=(op:string,value:Record<string,unknown>)=>parseLosslessJson(JSON.stringify({request:{operation:op,ip:'private-source'},reply:{code:300,detail:'success',...value}}))
const header=(n:string,time:string,total='9.99')=>({order_number:n,order_date:time,method:'private method',total})
test('NameSilo keeps both native day edges, filters padding, preserves decimal and rejects overlapping IDs',()=>{
 const a=header('11',day+' 00:00:00','0'),b=header('12',day+' 23:59:59','0.000000000000000003')
 const rows=[header('10','2026-07-01 23:59:59'),a,b,header('13','2026-07-03 00:00:00')]
 const orders=nameSiloOrders(wire('listOrders',{order:rows}),day)
 assert.deepEqual(orders,[{id:'11',date:a.order_date,total:'0'},{id:'12',date:b.order_date,total:b.total}])
 for(const bad of [[a,a],[header('15','2026-07-01 23:59:58')],[header('15','2026-02-30 00:00:00')],[{...a,total:0}]]){
  assert.throws(()=>nameSiloOrders(wire('listOrders',{order:bad}),day))
 }
 for(const bad of [{},{order:null},{order:[],has_more:true},{order:[],error:'partial'},{order:[],code:301}]){
  assert.throws(()=>nameSiloOrders(wire('listOrders',bad),day))
 }
 assert.deepEqual(nameSiloOrders(wire('listOrders',{order:[]}),day),[])
})
test('NameSilo credits use the native credit date and confirmed currency, independently of parent order gross',()=>{
 const h=header('75',day+' 23:59:59','1.50'),order={id:'75',date:h.order_date,total:'1.5'}
 const credit={description:'private.example',status:'Credited',credited_date:'2026-07-04 03:04:05',credited_amount:'0.80'}
 const payload=wire('orderDetails',{...h,order_details:[credit,{...credit,credited_amount:'0.20'},{status:'Processed'}]})
 const points=nameSiloCredits(payload,order,'EUR','2026-07-06T00:00:00Z')
 assert.deepEqual(points.map(([k,v,d])=>[k,v,d?.resourceId,d?.reportedDate,d?.currency]),[
  ['order_reported_credit_line_count','2','order/75','2026-07-04',undefined],
  ['order_reported_credit_amount','1','order/75','2026-07-04','EUR']])
 assert.equal(nameSiloCredits(payload,order,undefined,'2026-07-06T00:00:00Z').length,1)
 for(const invalid of [{order_number:'76'},{total:'3.00'},{order_details:[{...credit,credited_date:'2026-07-01 00:00:00'}]},
  {order_details:[{...credit,status:'Processed'}]},{order_details:[{...credit,credited_date:'2026-07-10 00:00:00'}]}]){
  assert.throws(()=>nameSiloCredits(wire('orderDetails',{...h,order_details:[credit],...invalid}),order,'USD','2026-07-06T00:00:00Z'))
 }
})
test('NameSilo separates USD funds, native account pager and private portfolio names',()=>{
 assert.equal(nameSiloBalance(wire('getAccountBalance',{balance:0}))[0]?.[2]?.currency,'USD')
 assert.throws(()=>nameSiloBalance(wire('listDomains',{balance:1})))
 assert.throws(()=>nameSiloBalance(wire('getAccountBalance',{balance:'1'})))
 assert.deepEqual(nameSiloDomains(wire('listDomains',{domains:[],pager:{page:1,pageSize:'100',total:'0'}})),[['active_domains','0']])
 const data={domains:[{domain:'private.example'}],pager:{page:1,pageSize:'100',total:'101'}}
 assert.deepEqual(nameSiloDomains(wire('listDomains',data)),[['active_domains','101']])
 assert.throws(()=>nameSiloDomains(wire('listDomains',{...data,pager:{page:2,pageSize:'100',total:'101'}})))
 assert.deepEqual(nameSiloPortfolios(wire('portfolioList',{portfolios:['private account']})),[['active_portfolios','1']])
 assert.throws(()=>nameSiloPortfolios(wire('portfolioList',{portfolios:['private','private']})))
})

import {findProvider} from '../src/catalog.ts'
import {collectNameSiloPage,nameSiloReportingDate} from '../namesilo/adapter.ts'

const at='2026-07-04T00:00:00Z'
const manifest=findProvider('namesilo')!
const credentials={apiKey:'synthetic-namesilo',orderCurrency:'EUR'}
function fixture(rows:Record<string,unknown>[],overrides:Record<string,unknown>={},calls:string[]=[]):typeof fetch{
 return async(input,init)=>{
  const url=new URL(String(input)),op=url.pathname.slice('/apibatch/'.length)
  assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  assert.equal(url.origin,'https://www.namesilo.com');assert.equal(url.pathname,'/apibatch/'+op)
  assert.equal(new Headers(init?.headers).get('authorization'),null)
  calls.push(op)
  const expected:Record<string,string>={version:'1',type:'json',key:credentials.apiKey}
  if(op==='listDomains')Object.assign(expected,{page:'1',pageSize:'100'})
  if(op==='countExpiringDomains')expected.daysCount='100'
  if(op==='listOrders')Object.assign(expected,{date_from:'2026-07-01 23:59:59',date_to:'2026-07-03 00:00:00'})
  const n=url.searchParams.get('order_number')??''
  if(op==='orderDetails')expected.order_number=n
  assert.deepEqual(Object.fromEntries(url.searchParams),expected)
  const upstream=Object.hasOwn(overrides,op)?overrides[op]:
   op==='getAccountBalance'?{balance:4.25}:op==='portfolioList'?{portfolios:[]}:
   op==='listDomains'?{domains:[],pager:{total:'0',page:1,pageSize:'100'}}:op==='countExpiringDomains'?{body:0}:
   op==='listOrders'?{order:rows}:op==='orderDetails'?{...rows.find(o=>o.order_number===n),
    order_details:[{status:'Credited',credited_amount:'0',credited_date:'2026-07-03 01:00:00',description:'raw-domain.example'}]}:
    assert.fail('unexpected NameSilo operation')
  return upstream instanceof Response?upstream:Response.json({request:{operation:op,ip:'private-forwarded-ip'},
   reply:{code:300,detail:'success',...upstream as object}})
 }
}
test('NameSilo bounded reads revalidate native cohort and retain independent sources, native dates and zero',async()=>{
 const orders=Array.from({length:6},(_,i)=>header(String(i+1),day+' 00:00:00','0.000000000000000003')),calls:string[]=[]
 const a=await collectNameSiloPage(manifest,credentials,at,fixture(orders,{portfolioList:new Response(null,{status:403})},calls))
 assert.equal(a.error,'unauthorized');assert.ok(a.nextCursor);assert.equal(calls.length,10)
 assert.equal(a.observations.find(o=>o.metricId==='namesilo.account_balance')?.currency,'USD')
 assert.equal(a.observations.find(o=>o.metricId==='namesilo.daily_gross_order_amount')?.value,'0.000000000000000018')
 assert.equal(a.observations.filter(o=>o.metricId==='namesilo.order_reported_credit_amount').length,5)
 assert.ok(a.observations.every(o=>!o.periodStart&&!o.periodEnd&&o.kind!=='cost'))
 assert.ok(!a.refreshMetricIds?.includes('namesilo.active_portfolios'));assert.ok(a.refreshMetricIds?.includes('namesilo.active_domains'))
 assert.ok(!JSON.stringify(a).match(/raw-domain|private-forwarded-ip|private method|synthetic-namesilo/))
 const b=await collectNameSiloPage(manifest,credentials,at,fixture(orders.reverse(),{},calls),undefined,undefined,a.nextCursor)
 assert.equal(calls.length,12);assert.equal(b.nextCursor,undefined)
 assert.ok(b.observations.every(o=>o.resourceId==='order/6'&&o.reportedDate==='2026-07-03'))
 assert.ok(b.refreshResourceMetrics?.every(s=>s.resourceId==='order/6'))
 await assert.rejects(collectNameSiloPage(manifest,credentials,at,fixture(orders.slice(1)),undefined,undefined,a.nextCursor),{code:'unsupported_cursor'})
})
test('NameSilo historical reads use explicit currency confirmation and preserve zero, missing and rate limits',async()=>{
 const orders=[header('99',day+' 23:59:59','10.01')],calls:string[]=[]
 const historic=await collectNameSiloPage(manifest,{apiKey:credentials.apiKey,billingCurrency:'JPY'},at,fixture(orders,{},calls),
  day,()=>'2026-07-04T10:00:00Z')
 assert.deepEqual(calls,['listOrders','orderDetails'])
 assert.deepEqual(historic.observations.map(o=>[o.metricId,o.value,o.reportedDate,o.currency]),
  [['namesilo.daily_order_count','1',day,undefined],['namesilo.order_reported_credit_line_count','1','2026-07-03',undefined]])
 assert.equal(historic.refreshResourceMetrics,undefined)
 const empty=await collectNameSiloPage(manifest,credentials,at,fixture([]),day)
 assert.deepEqual(empty.observations.map(o=>o.value),['0','0']);assert.equal(empty.sources?.at(-1)?.status,'no_data')
 const partial=await collectNameSiloPage(manifest,credentials,at,fixture(orders,{orderDetails:new Response(null,{status:429})}),day)
 assert.equal(partial.error,'rate_limited');assert.equal(partial.observations.length,2)
 assert.equal(nameSiloReportingDate(at),day)
 await assert.rejects(collectNameSiloPage(manifest,credentials,at,fixture([]),'2026-07-03'),{code:'invalid_timestamp'})
 await assert.rejects(collectNameSiloPage(manifest,credentials,at,fixture([],{listOrders:{partial:true}}),day),{code:'invalid_response'})
})
