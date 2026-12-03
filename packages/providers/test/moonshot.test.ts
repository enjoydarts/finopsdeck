import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory,findPlugin} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {moonshotBalanceAdapter} from '../moonshot/adapter.ts'
import {mapProviderQuotaWindows} from '../src/quota-mapping.ts'
import {historyRange} from '../../../apps/web/src/lib/server/history.ts'
const at='2026-12-03T02:00:00Z',day='2026-12-02',start='2026-12-01T16:00:00.000Z',end='2026-12-02T16:00:00.000Z'
const creds={apiKey:'sk-admin-fixture',region:'china'},token='sk-ms-synthetic-inference'
const key='sensitive-business-key',project='project-23',model='kimi-k2.5'
function fixture(changes:Record<string,unknown>={},calls:URL[]=[]):typeof fetch{
 return async(input,init)=>{
  const u=new URL(String(input)),name=u.pathname.split('/').at(-1)!
  calls.push(u);assert.equal(u.origin,'https://api.moonshot.cn');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+creds.apiKey)
  if(['daily_bills','product_bills','completions'].includes(name)){
   assert.equal(Number(u.searchParams.get('start')),Date.parse(start));assert.equal(Number(u.searchParams.get('end')),Date.parse(end))
   if(name==='completions')assert.equal(u.searchParams.get('granularity'),'1d')
   if(name==='product_bills')assert.equal(u.searchParams.get('limit'),'1000')
  }
  const data:Record<string,unknown>={
   organizations:{id:'org-verified',group_id:'tier-4',auth_type:'enterprise',name:'private firm',creator_uid:'private-person'},
   account:{available_balance:-1,total_consume:100005,total_recharge_amount:100000,total_voucher_amount:42},
   rate_limits:{max_concurrency:30,max_requests_per_minute:40,max_token_per_minute:500,max_token_per_day:12000},
   projects:{data:[{id:project,name:'private project',created_at:start,archived_at:null,daily_consume_limit:0,monthly_consume_limit:150000,total_consume_limit:null}]},
   product_bills:{data:[],has_more:false,next:null},
   daily_bills:{data:[{date:day,total_fee:100005,recharge_fee:5,voucher_fee:100000,model_details:[]}],has_more:false,next:null},
   completions:{data:[{bucket_time:start,model_id:model,project_id:project,key,prompt_tokens:11,completion_tokens:6,cached_tokens:7,request_count:2,cache_write_5m_tokens:2}],has_more:false,next:null}
  }
  const dataRow=Object.hasOwn(changes,name)?changes[name]:data[name]
  assert.notEqual(dataRow,undefined,name);return dataRow instanceof Response?dataRow:Response.json(dataRow)
 }
}
test('Moonshot scopes international and China inference funds, preserving exact, separate cash deficits and voucher balances',async()=>{
 for(const [region,currency,origin] of [['global','USD','https://api.moonshot.ai'],['china','CNY','https://api.moonshot.cn']]){
  const p=await collectProviderPage('moonshot',{apiKey:token,region},at,undefined,async(input,init)=>{
   assert.equal(String(input),origin+'/v1/users/me/balance')
   assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+token)
   return new Response('{"code":0,"data":{"available_balance":1.000000000000000001,"cash_balance":-5,"voucher_balance":1.000000000000000001},"status":true,"scode":"0x0"}',{headers:{'content-type':'application/json'}})
  })
  assert.deepEqual(p.observations.map(o=>[o.metricId,o.value,o.currency]),[
   ['moonshot.available_balance','1.000000000000000001',currency],['moonshot.cash_balance','-5',currency],['moonshot.voucher_balance','1.000000000000000001',currency]])
  assert.ok(p.observations.every(o=>o.kind==='balance'));assert.ok(!p.observations.some(o=>o.costEvidence))
  assert.equal(p.moonshotBillingEvidence,undefined)
 }
})
test('Kimi SDK plugin takes the balance currency from its bound transport',async()=>{
 const plugin=findPlugin('moonshot')!
 const http=createProviderHttp(plugin.manifest,moonshotBalanceAdapter,{apiKey:token,region:'china'},async(input)=>{
  assert.equal(String(input),'https://api.moonshot.cn/v1/users/me/balance')
  return Response.json({code:0,status:true,data:{available_balance:12}})
 })
 const context={resourceId:'account',now:at,billingCurrency:'USD',http}
 assert.deepEqual((await plugin.collect(context,'snapshot')).observations.map(x=>[x.value,x.currency]),[['12','CNY']])
 await assert.rejects(plugin.collect({...context,http:{get:async()=>({})}},'snapshot'),{code:'invalid_response'})
})
test('Kimi imports ready dates only and retains true unlimited versus money limit with no measured spend',async()=>{
 const release=Date.parse('2026-12-02T23:00:00.000Z')
 assert.equal(historyRange(day,day,'moonshot',release-1),null)
 assert.deepEqual(historyRange(day,day,'moonshot',release),{first:day,last:day})
 const {observations}=await collectProviderPage('moonshot',creds,at,undefined,fixture())
 const limits=mapProviderQuotaWindows('fixture', 'local',observations)
 assert.deepEqual(limits,[])
 const caps=mapProviderQuotaWindows('moonshot','local',observations)
 assert.deepEqual(caps.map(({limitKind,limit,used,windowType,windowStart,windowEnd})=>
  [limitKind,limit,used,windowType,windowStart,windowEnd]),[
  ['unlimited',null,null,'calendar','2026-12-02T16:00:00.000Z','2026-12-03T16:00:00.000Z'],
  ['finite','1.5',null,'calendar','2026-11-30T16:00:00.000Z','2026-12-31T16:00:00.000Z'],
  ['unlimited',null,null,'lifetime',null,null]
 ])
})
test('Moonshot admin history binds original regional amount to complete UTC+08 day, preserves funding axes and scoped usage',async()=>{
 const p=await collectProviderHistory('moonshot',creds,day,at,fixture())
 assert.equal(p.error,undefined)
 const find=(id:string,scope='account')=>p.observations.find(o=>o.metricId==='moonshot.'+id&&o.resourceId===scope)
 const total=find('daily_billed_fee')
 assert.deepEqual(p.moonshotBillingEvidence,{billingAccountId:'china/org-verified',currency:'CNY',reportedDate:day})
 assert.deepEqual([total?.currency,total?.value,total?.reportedDate,total?.periodStart,total?.periodEnd,total?.costEvidence?.billingAccountId],['CNY','1.00005',day,start,end,'china/org-verified'])
 assert.equal(find('daily_recharge_deduction')?.value,'0.00005')
 assert.equal(find('daily_voucher_deduction')?.value,'1');assert.equal(p.observations.filter(o=>o.kind==='cost').length,1)
 assert.equal(find('daily_prompt_tokens')?.value,'11');assert.equal(find('daily_cache_write_5m_tokens')?.value,'2')
 assert.equal(find('daily_cache_write_1h_tokens'),undefined)
 assert.ok(!JSON.stringify(p).includes(key)&&!JSON.stringify(p).includes('private'))
})
test('Moonshot isolates permissions, malformed bills and duplicate business usage without claiming zero',async()=>{
 const denied=new Response(null,{status:403}),duplicate={bucket_time:start,model_id:model,project_id:project,key,prompt_tokens:0,completion_tokens:0,cached_tokens:0,request_count:0}
 const p=await collectProviderHistory('moonshot',creds,day,at,fixture({organizations:denied,completions:{data:[duplicate,duplicate],has_more:false,next:null}}))
 assert.equal(p.observations.find(o=>o.metricId==='moonshot.daily_billed_fee')?.costEvidence,undefined)
 assert.equal(p.moonshotBillingEvidence,undefined)
 assert.equal(p.sources?.find(s=>s.id==='moonshot-admin-usage')?.status,'unavailable')
 assert.ok(!p.observations.some(o=>o.metricId==='moonshot.daily_prompt_tokens'))
 for(const body of [{data:[],has_more:false,next:'dangling'},{data:[{date:day,total_fee:5,recharge_fee:7,voucher_fee:0,model_details:[]}],has_more:false,next:null}]){
  const p=await collectProviderHistory('moonshot',creds,day,at,fixture({daily_bills:body}))
  assert.equal(p.sources?.find(s=>s.id==='moonshot-admin-daily-bills')?.status,'unavailable')
  assert.ok(!p.observations.some(o=>o.kind==='cost'))
 }
})
test('Moonshot keeps project stock, recharges and caps separate and carries the original intake date through native readiness',async()=>{
 const calls:URL[]=[]
 const p=await collectProviderPage('moonshot',creds,at,undefined,fixture({
  account:{available_balance:-1,total_consume:16,total_recharge_amount:5,total_voucher_amount:30},
  rate_limits:{max_concurrency:1,max_requests_per_minute:15,max_token_per_minute:300,max_token_per_day:15000},
  projects:{data:[{id:project,daily_consume_limit:26,monthly_consume_limit:0,total_consume_limit:null}]}
 },calls))
 const point=(id:string)=>p.observations.find(r=>r.metricId==='moonshot.'+id)
 assert.deepEqual([point('admin_available_balance')?.value,point('cumulative_recharges')?.value,point('max_requests_per_minute')?.value],['-0.00001','0.00005','15'])
 assert.equal(point('project_total_spend_limit')?.quotaLimitKind,'unlimited')
 assert.equal(point('project_monthly_spend_limit')?.quotaLimitKind,'unlimited')
 assert.equal(point('project_daily_spend_limit')?.value,'0.00026')
 assert.match(point('project_daily_spend_limit')!.resourceId,/^project\/[a-f0-9]{64}$/)
 assert.ok(!JSON.stringify(p).includes(project))
 assert.equal(calls.length,7)
 await assert.rejects(collectProviderHistory('moonshot',creds,day,'2026-12-02T22:59:59Z',async()=>assert.fail()),{code:'invalid_timestamp'})
 const empty=await collectProviderHistory('moonshot',creds,day,at,fixture({daily_bills:{data:[],has_more:false,next:null},product_bills:{data:[],has_more:false,next:null},completions:{data:[],has_more:false,next:null}}))
 assert.ok(!empty.observations.length&&empty.sources?.some(s=>s.status==='no_data'))
 assert.deepEqual(empty.moonshotBillingEvidence,{billingAccountId:'china/org-verified',currency:'CNY',reportedDate:day})
 const c=await collectProviderHistory('moonshot',{apiKey:token},day,at,async()=>assert.fail('unexpected inference-key history call'))
 assert.deepEqual(c.observations,[])
})
test('Moonshot replicates dated filters across cursors and withholds only usage after duplicates, cycles or a third-page overflow',async()=>{
 const base={bucket_time:start,model_id:model,project_id:project,prompt_tokens:9,completion_tokens:8,cached_tokens:3,request_count:1}
 for(const failure of ['','duplicate','cycle','overflow']){
  const queried:(string|null)[]=[]
  const get:typeof fetch=async(input,init)=>{
   const url=new URL(String(input));if(!url.pathname.endsWith('/completions'))return fixture()(input,init)
   assert.equal(url.searchParams.get('start'),String(Date.parse(start)));assert.equal(url.searchParams.get('end'),String(Date.parse(end)))
   const cursor=url.searchParams.get('cursor'),i=queried.length;queried.push(cursor)
   const next=i===0?'cursor-one':i===1&&failure==='cycle'?'cursor-one':failure==='overflow'?'cursor-'+(i+1):null
   const row={...base,key:failure==='duplicate'?key:key+i,...(i===1?{cache_write_1h_tokens:2}:{})}
   return Response.json({data:[row],has_more:next!==null,next})
  }
  const p=await collectProviderHistory('moonshot',creds,day,at,get)
  if(failure){
   assert.ok(p.error, failure+' '+JSON.stringify(queried)+' '+JSON.stringify(p.sources));assert.ok(!p.observations.some(o=>o.metricId==='moonshot.daily_requests'))
   assert.ok(p.observations.some(o=>o.metricId==='moonshot.daily_billed_fee'))
   assert.ok(queried.length<=3)
  }else{
   assert.deepEqual(queried,[null,'cursor-one'])
   assert.equal(p.observations.find(o=>o.metricId==='moonshot.daily_requests')?.value,'2')
   assert.ok(!p.observations.some(o=>o.metricId.endsWith('cache_write_1h_tokens')))
  }
 }
})
test('Moonshot accepts exact decimal funds that add to a whole amount and protects previous caps after incomplete inventories',async()=>{
 const funds=await collectProviderPage('moonshot',{apiKey:token},at,undefined,async()=>new Response(
  '{"code":0,"status":true,"data":{"available_balance":2.00,"voucher_balance":0.50,"cash_balance":1.50}}',{headers:{'content-type':'application/json'}}))
 assert.deepEqual(funds.observations.map(o=>o.value),['2','1.5','0.5'])
 for(const bad of [{data:[],has_more:true,next:'page2'},{data:[],has_more:false,next:null},{data:[],isIncomplete:true}]){
  const p=await collectProviderPage('moonshot',creds,at,undefined,fixture({projects:bad,rate_limits:{max_concurrency:-1,max_requests_per_minute:1,max_token_per_minute:5,max_token_per_day:100}}))
  assert.equal(p.sources?.find(s=>s.id==='moonshot-admin-projects')?.status,'unavailable')
  assert.equal(p.sources?.find(s=>s.id==='moonshot-admin-rate-limits')?.status,'unavailable')
  assert.ok(!p.refreshResourceMetrics?.some(r=>r.metricIds.includes('moonshot.project_daily_spend_limit')))
  assert.ok(p.observations.some(x=>x.kind==='cost'))
 }
})

test('Moonshot keeps each product/type/business tuple separate from the ledger, even across pages and with slashes or new categories',async()=>{
 const row={product:'kimi-k2/standard',product_type:'model',business_type:'inference',total_fee:110005,recharge_fee:5,voucher_fee:110000}
 const other={...row,product:'standard',business_type:'inference/kimi-k2',recharge_fee:0,voucher_fee:0,total_fee:0}
 const cursors:(string|null)[]=[]
 const p=await collectProviderHistory('moonshot',creds,day,at,async(input,init)=>{
  const url=new URL(String(input));if(!url.pathname.endsWith('/product_bills'))return fixture()(input,init)
  const cursor=url.searchParams.get('cursor');cursors.push(cursor)
  assert.equal(url.searchParams.get('start'),String(Date.parse(start)));assert.equal(url.searchParams.get('end'),String(Date.parse(end)))
  assert.equal(url.searchParams.get('limit'),'1000')
  return Response.json(cursor===null?{data:[row],has_more:true,next:'next-product-page'}:{data:[other],has_more:false,next:null})
 })
 assert.equal(p.error,undefined)
 assert.deepEqual(cursors,[null,'next-product-page'])
 const details=p.observations.filter(o=>o.metricId==='moonshot.daily_product_fee')
 assert.deepEqual(details.map(o=>[o.resourceId,o.value,o.kind,o.currency,o.coverage]),[
  ['product/model/inference/kimi-k2%2Fstandard','1.10005','gauge','CNY','resource'],
  ['product/model/inference%2Fkimi-k2/standard','0','gauge','CNY','resource']])
 assert.ok(details.every(o=>o.reportedDate===day&&o.periodStart===start&&o.periodEnd===end&&!o.costEvidence))
 assert.equal(p.observations.filter(o=>o.kind==='cost').length,1)
 for(const data of [[row,row],[{...row,total_fee:1}],[{...row,product:'private@example.invalid'}],[{...row,business_type:null}]]){
  const p=await collectProviderHistory('moonshot',creds,day,at,fixture({product_bills:{data,has_more:false,next:null}}))
  assert.equal(p.sources?.find(s=>s.id==='moonshot-admin-product-bills')?.status,'unavailable')
  assert.ok(p.observations.every(o=>!o.metricId.startsWith('moonshot.daily_product_')))
  assert.ok(p.observations.some(o=>o.metricId==='moonshot.daily_billed_fee'))
 }
})
