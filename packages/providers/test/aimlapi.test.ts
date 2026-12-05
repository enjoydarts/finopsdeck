import assert from 'node:assert/strict'
import test from 'node:test'
import {ProviderError} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/catalog.ts'
import {collectAimlapiPage} from '../aimlapi/adapter.ts'
import {keyId} from '../aimlapi/data.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const manifest=findProvider('aimlapi')!,key='TEST1234-fixture',management='fixture-management-read',creds={apiKey:key}
const now='2026-12-01T11:00:00.000Z',day='2026-11-30',start=day+'T00:00:00.000Z',end='2026-12-01T00:00:00.000Z'
const detail={user_id:475,email:'private@example.invalid',current_balance:12.75,currency:'USD',
 autotopup_settings:{is_enabled:false,threshold:0,amount:10,currency:'USD'}}
const legacy={balance:'8793000.000005',lowBalance:false,lowBalanceThreshold:0,lastUpdated:now}
const entry=(ref:string|null='discard-fixture-inference',amount=.125,model:string|null='fixture/model')=>({created_at:day+'T23:54:00Z',
 direction:'CHARGE',type:'MODEL_USAGE',amount:{usd:amount,credits:125},model,reference_id:ref})
const page=(data:unknown[],next:string|null=null)=>({data,pagination:{has_more:next!==null,next_cursor:next}})
const movement={...entry('discard-fixture-payment',30,null),direction:'TOPUP',type:'PAYMENT'}
const analytics=(prefix:string|null=null)=>({api_key_prefix:prefix,start,end,currency:'USD',spend:.125000001,requests:1,
 models:[{model:'fixture/model',spend:.125,requests:1}],groups:[
 {day,model:'fixture/model',spend:.125,tokens:{input:150,output:12,total:162},requests:{total:2,charged:1,succeeded:1,failed:1}}]})
const managed=(prefix:string)=>({prefix,name:'discard-key-label',disabled:false,scopes:null,created_at:start,updated_at:start,
 limit:{retention:'month',threshold:2.5},monthly_usage:345})
type Overrides=Partial<Record<'detail'|'wallet'|'legacy'|'charges'|'movements'|'analytics'|'inventory',unknown>>
function mock(over:Overrides={},names=['TEST1234'],other:(prefix:string|null)=>unknown=analytics){
 const calls:string[]=[],cursors:(string|null)[]=[],prefixes:string[]=[]
 const value=(name:keyof Overrides,fallback:unknown)=>Object.hasOwn(over,name)?over[name]:fallback
 const fetcher:typeof fetch=async(input,init)=>{
  const u=new URL(String(input)),q=u.searchParams,h=new Headers(init?.headers);calls.push(u.pathname)
  assert.equal(u.origin,'https://api.aimlapi.com');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual');assert.equal(init?.credentials,'omit')
  const admin=u.pathname==='/v1/keys'||q.has('key_prefix');assert.equal(h.get('authorization'),'Bearer '+(admin?management:key))
  let data:unknown
  if(u.pathname==='/v2/billing/detail')data=value('detail',detail)
  else if(u.pathname==='/v2/billing')data=value('wallet',{current_balance:15,currency:'USD'})
  else if(u.pathname==='/v1/billing/balance')data=value('legacy',legacy)
  else if(u.pathname==='/v1/keys')data=value('inventory',{data:names.map(managed)})
  else if(u.pathname==='/v2/usage/detail'){
   assert.equal(q.get('group_by'),'day,model');assert.equal(q.get('tz'),'UTC');assert.equal(q.get('start'),start);assert.equal(q.get('end'),end)
   const prefix=q.get('key_prefix');if(prefix)prefixes.push(prefix)
   data=value('analytics',other(prefix))
  }else{
   assert.equal(u.pathname,'/v2/billing/transactions');assert.equal(q.get('from'),start);assert.equal(q.get('to'),end);assert.equal(q.get('limit'),'100')
   if(q.has('direction')){
    assert.equal(q.get('direction'),'CHARGE');assert.equal(q.get('type'),'MODEL_USAGE');cursors.push(q.get('cursor'));data=value('charges',page([entry()]))
   }else{assert.ok(!q.has('type'));data=value('movements',page([movement,entry()]))}
  }
  if(typeof data==='function')data=data(q)
  return data instanceof Response?data:Response.json(data)
 }
 return {fetcher,calls,cursors,prefixes}
}
const value=(p:Awaited<ReturnType<typeof collectAimlapiPage>>,name:string,scope='account')=>p.observations.find(o=>o.metricId==='aimlapi.'+name&&o.resourceId===scope)

test('AI/ML API separates the authoritative USD posting ledger, wallet funding, key attribution, and legacy credits',async()=>{
 const test=mock(),p=await collectAimlapiPage(manifest,creds,now,test.fetcher,undefined,()=>now),scope=await keyId('TEST1234')
 assert.equal(p.error,undefined);assert.equal(test.calls.length,5);assert.ok(!test.calls.includes('/v2/billing'))
 assert.equal(value(p,'wallet_balance')?.value,'12.75');assert.equal(value(p,'balance_credits',scope)?.value,'8793000.000005')
 assert.equal(value(p,'low_balance',scope)?.value,'0');assert.equal(value(p,'auto_topup_enabled')?.value,'0');assert.equal(value(p,'auto_topup_threshold')?.value,'0')
 const posted=value(p,'daily_reported_model_cost')!
 assert.deepEqual([posted.value,posted.currency,posted.reportedDate,posted.periodStart,posted.periodEnd,posted.costEvidence?.billingAccountId],
  ['0.125','USD',day,start,end,'475'])
 assert.equal(value(p,'daily_wallet_movement_amount','movement/topup/payment')?.value,'30')
 assert.equal(value(p,'daily_key_spend',scope)?.value,'0.125000001');assert.equal(value(p,'daily_key_model_spend',scope+'/model/fixture%2Fmodel')?.value,'0.125')
 assert.equal(value(p,'daily_key_model_requests',scope+'/model/fixture%2Fmodel')?.value,'2')
 assert.equal(value(p,'daily_key_model_failed_requests',scope+'/model/fixture%2Fmodel')?.value,'1')
 assert.equal(value(p,'daily_key_model_total_tokens',scope+'/model/fixture%2Fmodel')?.value,'162')
 const cost=await mapCostRecords('aimlapi','fixture',p.observations)
 assert.equal(cost.length,1);assert.equal(cost[0]?.reportedCost,'0.125');assert.equal(cost[0]?.billedCost,null)
 assert.doesNotMatch(JSON.stringify(p),/discard-|fixture-management|TEST1234|private@example/)
})

test('AI/ML API binds opaque same-day ledger pages and withholds charges on bad filters, duplicates, and cap',async()=>{
 const next='opaque+/=:%',valid=mock({movements:page([entry(),{...entry(null,.2,null),created_at:start}]),charges:(q:URLSearchParams)=>q.get('cursor')===next?page([{...entry(null,.2,null),created_at:start}]):page([entry()],next)})
 const p=await collectAimlapiPage(manifest,creds,now,valid.fetcher,day)
 assert.deepEqual(valid.cursors,[null,next]);assert.equal(value(p,'daily_reported_model_cost')?.value,'0.325')
 assert.equal(p.aimlapiWalletEvidence,undefined)
 assert.ok(!valid.calls.includes('/v1/billing/balance'))
 for(const bad of [page([{...entry(),direction:'TOPUP'}]),page([{...entry(),type:'REFUND'}]),page([{...entry(),created_at:end}]),
  page([entry(),entry()]),{data:[],pagination:{has_more:false,next_cursor:'extra'}},page([],next),
  (q:URLSearchParams)=>q.has('cursor')?page([entry()],next):page([entry()],next),
  (q:URLSearchParams)=>{const n=Number(q.get('cursor')??0);return page([entry('ref-'+n)],String(n+1))}]){
  const f=mock({charges:bad}),badResult=await collectAimlapiPage(manifest,creds,now,f.fetcher,day)
  assert.ok(badResult.error);assert.ok(!value(badResult,'daily_reported_model_cost'));assert.ok(f.cursors.length<=10)
  assert.ok(badResult.observations.some(p=>p.metricId==='aimlapi.daily_key_spend'));assert.deepEqual(await mapCostRecords('aimlapi','fixture',badResult.observations),[])
 }
})

test('AI/ML API accepts ledger-proven zero, skips account cost without identity and preserves optional reports independently',async()=>{
 const f=mock({charges:page([]),movements:page([])}),empty=await collectAimlapiPage(manifest,creds,now,f.fetcher,day)
 assert.equal(value(empty,'daily_reported_model_cost')?.value,'0');assert.equal((await mapCostRecords('aimlapi','fixture',empty.observations)).length,1)
 const no=mock({detail:new Response(null,{status:403})}),p=await collectAimlapiPage(manifest,creds,now,no.fetcher)
 assert.equal(value(p,'wallet_balance')?.value,'15');assert.equal(value(p,'daily_reported_model_cost'),undefined);assert.equal(no.cursors.length,0)
 const wrong=mock({detail:{...detail,currency:'EUR'}}),denied=await collectAimlapiPage(manifest,creds,now,wrong.fetcher,day)
 assert.equal(value(denied,'daily_reported_model_cost'),undefined)
 const limited=mock({charges:new Response(null,{status:429,headers:{'Retry-After':'10'}})}),partial=await collectAimlapiPage(manifest,creds,now,limited.fetcher)
 assert.equal(partial.error,'rate_limited');assert.ok(partial.retryAt!>Date.now());assert.equal(value(partial,'wallet_balance')?.value,'12.75')
})

test('AI/ML API requires a matching key, window and native groups; malformed breakdown does not hide proven key totals',async()=>{
 const scope=await keyId('TEST1234')
 for(const analysis of [{...analytics(),groups:[{...analytics().groups[0],day:'2026-11-29'}]},
  {...analytics(),groups:[...analytics().groups,...analytics().groups]}, {...analytics(),groups:[]}]){
  const p=await collectAimlapiPage(manifest,creds,now,mock({analytics:analysis}).fetcher,day)
  assert.equal(value(p,'daily_key_spend',scope)?.value,'0.125000001');assert.ok(!value(p,'daily_key_model_requests',scope+'/model/fixture%2Fmodel'))
  assert.ok(value(p,'daily_reported_model_cost'))
 }
 for(const analysis of [{...analytics(),api_key_prefix:'NOT_THIS'},{...analytics(),end:start},{...analytics(),currency:'EUR'}]){
  const p=await collectAimlapiPage(manifest,creds,now,mock({analytics:analysis}).fetcher,day)
  assert.equal(value(p,'daily_key_spend',scope),undefined);assert.ok(value(p,'daily_reported_model_cost'))
 }
})
test('AI/ML API binds optional management reads to the primary roster, hashes prefixes and resumes without repeating wallet reads',async()=>{
 const names=['TEST1234',...Array.from({length:7},(_,i)=>'CHILD00'+i)],all={...creds,managementKey:management}
 const f=mock({},names),first=await collectAimlapiPage(manifest,all,now,f.fetcher)
 assert.equal(value(first,'visible_keys')?.value,'8')
 const childScope=await keyId('CHILD000');assert.equal(value(first,'monthly_key_spending_limit',childScope)?.value,'2.5')
 assert.doesNotMatch(JSON.stringify(first),/CHILD00|TEST1234|discard-key-label/);assert.ok(first.nextCursor)
 const firstCount=f.calls.length,second=await collectAimlapiPage(manifest,all,now,f.fetcher,undefined,undefined,first.nextCursor)
 assert.equal(f.calls.length-firstCount,7);assert.equal(value(second,'daily_key_spend',childScope)?.value,'0.125000001')
 assert.equal(second.aimlapiWalletEvidence,undefined)
 assert.equal(second.aimlapiModelCostDay,undefined)
 assert.ok(second.nextCursor);const third=await collectAimlapiPage(manifest,all,now,f.fetcher,undefined,undefined,second.nextCursor)
 assert.equal(third.nextCursor,undefined);assert.equal(new Set(f.prefixes).size,7);assert.equal(f.calls.filter(x=>x==='/v2/billing/detail').length,1)
 await assert.rejects(collectAimlapiPage(manifest,all,now,mock({},names.slice(0,-1)).fetcher,undefined,undefined,first.nextCursor),{code:'unsupported_cursor'})
 const drift=mock({},['EXTERNAL']),wrong=await collectAimlapiPage(manifest,all,now,drift.fetcher)
 assert.equal(value(wrong,'visible_keys'),undefined);assert.equal(wrong.nextCursor,undefined);assert.notEqual(value(wrong,'daily_reported_model_cost'),undefined)
 for(const d of ['2026-12-01','2026-11-31','wrong']){
  await assert.rejects(collectAimlapiPage(manifest,creds,now,async()=>assert.fail('no read'),d),(e:unknown)=>e instanceof ProviderError&&e.code==='invalid_timestamp')
 }
})

test('AI/ML API withholds indistinguishable null-reference postings even across pages and timestamp spellings',async()=>{
 const a=entry(null),equivalent={...a,created_at:'2026-12-01T00:54:00+01:00'}
 for(const charges of [page([a,equivalent]),(q:URLSearchParams)=>q.has('cursor')?page([equivalent]):page([a,entry('different')],'next')]){
  const p=await collectAimlapiPage(manifest,creds,now,mock({charges}).fetcher,day)
  assert.equal(p.error,'invalid_response');assert.equal(value(p,'daily_reported_model_cost'),undefined)
 }
 const distinct=await collectAimlapiPage(manifest,creds,now,mock({charges:page([a,entry(null,.25)]),movements:page([a,entry(null,.25)])}).fetcher,day)
 assert.equal(value(distinct,'daily_reported_model_cost')?.value,'0.375')
 const future=await collectAimlapiPage(manifest,creds,now,mock({legacy:{...legacy,lastUpdated:'2026-12-01T11:00:00.001Z'}}).fetcher)
 assert.equal(value(future,'balance_credits',await keyId('TEST1234')),undefined);assert.equal(value(future,'wallet_balance')?.value,'12.75')
})

test('AI/ML API withholds financially contradictory complete ledgers, and preserves independent verified sources',async()=>{
 for(const movements of [page([]),page([entry(null,.05)]),page([{...entry(),amount:{usd:.125,credits:300}}]),page([entry('1',.0625),entry('2',.0625)])]){
  const p=await collectAimlapiPage(manifest,creds,now,mock({movements}).fetcher)
  assert.equal(p.error,'invalid_response');assert.equal(value(p,'daily_reported_model_cost'),undefined)
  assert.deepEqual(p.aimlapiWalletEvidence,{billingAccountId:'475',observedAt:now,postingDate:day,autoTopUpEnabled:false})
  assert.ok(!p.refreshMetricIds?.includes('aimlapi.daily_reported_model_cost'));assert.ok(value(p,'wallet_balance'))
 }
 const stale=await collectAimlapiPage(manifest,creds,now,mock({charges:page([])}).fetcher,day)
 assert.equal(value(stale,'daily_reported_model_cost'),undefined)
 const independent=await collectAimlapiPage(manifest,creds,now,mock({movements:new Response(null,{status:403})}).fetcher,day)
 assert.equal(value(independent,'daily_reported_model_cost')?.value,'0.125')
})

test('AI/ML API wallet evidence uses the detailed balance and final charge receipts across UTC midnight',async()=>{
 const before='2026-12-01T23:59:59.997Z',after='2026-12-02T00:00:00.004Z'
 const f=mock({detail:{...detail,autotopup_settings:{is_enabled:true}},charges:page([]),movements:page([])})
 let received=before
 const fetcher:typeof fetch=async(input,init)=>{
  if(new URL(String(input)).searchParams.has('direction')){
   await new Promise<void>(resolve=>setImmediate(resolve))
   received=after
  }
  return f.fetcher(input,init)
 }
 const p=await collectAimlapiPage(manifest,creds,now,fetcher,undefined,()=>received)
 assert.equal(f.calls.length,5)
 assert.deepEqual(p.aimlapiWalletEvidence,{billingAccountId:'475',observedAt:before,postingDate:day,debitObservedAt:after,autoTopUpEnabled:true})
 const balance=value(p,'wallet_balance')!,debit=value(p,'daily_reported_model_cost')!
 assert.equal(balance.observedAt,p.aimlapiWalletEvidence.observedAt)
 assert.equal(debit.observedAt,p.aimlapiWalletEvidence.debitObservedAt)
 assert.equal(debit.costEvidence?.billingAccountId,p.aimlapiWalletEvidence.billingAccountId)
 assert.equal(debit.value,'0')
 assert.deepEqual(p.aimlapiModelCostDay,{billingAccountId:'475',postingDate:day,observedAt:after,status:'complete'})
})

test('day receipts identify authenticated regular and historical model postings, including explicit zero',async()=>{
 const at='2026-12-02T00:00:01.000Z'
 for(const date of [undefined,day]){
  const complete=await collectAimlapiPage(manifest,creds,now,mock({charges:page([]),movements:page([])}).fetcher,date,()=>at)
  assert.deepEqual(complete.aimlapiModelCostDay,{billingAccountId:'475',postingDate:day,observedAt:at,status:'complete'})
  assert.equal(value(complete,'daily_reported_model_cost')?.observedAt,at)
  for(const bad of [{detail:{...detail,user_id:'475'}},{charges:new Response(null,{status:429})},
   {charges:new Response(null,{status:503})},{charges:new Response(null,{status:403})}]){
   const result=await collectAimlapiPage(manifest,creds,now,mock(bad).fetcher,date,()=>at)
   assert.equal(result.aimlapiModelCostDay,undefined)
  }
 }
})

test('a scoped malformed or contradicted charge read stamps the invalidation at receipt even when other reports fail',async()=>{
 const at='2026-12-01T11:25:00.000Z'
 for(const scenario of [{charges:page([{...entry(),type:'PAYMENT'}]),movements:new Response(null,{status:503}),analytics:new Response(null,{status:429})},
  {movements:page([])}]){
  const p=await collectAimlapiPage(manifest,creds,now,mock(scenario).fetcher,day,()=>at)
  assert.deepEqual(p.aimlapiModelCostDay,{billingAccountId:'475',postingDate:day,observedAt:at,status:'invalid'})
  assert.equal(value(p,'daily_reported_model_cost'),undefined)
 }
 const f=mock({movements:page([])})
 let received=now
 const delayedMovements:typeof fetch=async(input,init)=>{
  const u=new URL(String(input))
  if(u.pathname==='/v2/billing/transactions'&&!u.searchParams.has('direction')){
   await new Promise<void>(resolve=>setImmediate(resolve))
   received=at
  }
  return f.fetcher(input,init)
 }
 const contradicted=await collectAimlapiPage(manifest,creds,now,delayedMovements,day,()=>received)
 assert.deepEqual(contradicted.aimlapiModelCostDay,{billingAccountId:'475',postingDate:day,observedAt:at,status:'invalid'})
})

test('AI/ML API wallet evidence requires numeric detail identity and uses only validated auto top-up settings',async()=>{
 for(const bad of [new Response(null,{status:403}),{...detail,user_id:'475'},{...detail,user_id:0}]){
  const f=mock({detail:bad}),p=await collectAimlapiPage(manifest,creds,now,f.fetcher)
  assert.equal(value(p,'wallet_balance')?.value,'15')
  assert.equal(p.aimlapiWalletEvidence,undefined)
 }
 for(const bad of [undefined,{is_enabled:'false'},{is_enabled:true,amount:5,currency:'EUR'}]){
  const f=mock({detail:{...detail,current_balance:-1,autotopup_settings:bad}}),p=await collectAimlapiPage(manifest,creds,now,f.fetcher)
  assert.equal(value(p,'wallet_balance')?.value,'-1')
  assert.equal(value(p,'auto_topup_enabled'),undefined)
  assert.deepEqual(p.aimlapiWalletEvidence,{billingAccountId:'475',observedAt:now,postingDate:day,debitObservedAt:now})
 }
 const f=mock({charges:new Response(null,{status:403})}),p=await collectAimlapiPage(manifest,creds,now,f.fetcher)
 assert.deepEqual(p.aimlapiWalletEvidence,{billingAccountId:'475',observedAt:now,postingDate:day,autoTopUpEnabled:false})
 const early=day+'T23:59:59.999Z',premature=await collectAimlapiPage(manifest,creds,now,mock().fetcher,undefined,()=>early)
 assert.deepEqual(await mapCostRecords('aimlapi','fixture',premature.observations),[])
 assert.deepEqual(premature.aimlapiWalletEvidence,{billingAccountId:'475',observedAt:early,postingDate:day,autoTopUpEnabled:false})
})
