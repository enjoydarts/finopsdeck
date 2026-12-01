import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/index.ts'
import {collectSiliconflowPage} from '../siliconflow/adapter.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
const m=findProvider('siliconflow')!
const at='2026-12-01T12:00:00.000Z',received='2026-12-01T12:00:01.000Z',credentials={apiKey:'synthetic'}
const wallet={code:20000,status:true,message:'OK',data:{id:'private-account',name:'private-user',email:'private@example.invalid',
  totalBalance:'88.880000000000000009',chargeBalance:'88',balance:'0.880000000000000009'}}
const models={object:'list',data:[{id:'public/example-model',object:'model',created:0,owned_by:'private-owner'}]}
function fetcher(balance:unknown=wallet,list:unknown=models):typeof fetch{return async(input,init)=>{
  const url=new URL(String(input))
  assert.equal(url.origin,'https://api.siliconflow.com')
  assert.equal(init?.method,'GET')
  assert.equal(init?.redirect,'manual')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic')
  assert.equal(url.search,'')
  const body=url.pathname==='/v1/user/info'?balance:url.pathname==='/v1/models'?list:assert.fail('unexpected endpoint')
  return body instanceof Response?body:Response.json(body)
}}
test('SiliconFlow preserves exact international wallet values and separates model visibility from account spend',async()=>{
  const page=await collectSiliconflowPage(m,credentials,at,fetcher(),()=>received)
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(p=>[p.metricId,p.value,p.currency]),[
    ['siliconflow.total_balance','88.880000000000000009','USD'],['siliconflow.charge_balance','88','USD'],
    ['siliconflow.credit_balance','0.880000000000000009','USD'],['siliconflow.visible_model_count','1',undefined],['siliconflow.model_listed','1',undefined]])
  assert.deepEqual(page.resources,[{id:'model/public/example-model',name:'public/example-model'}])
  assert.deepEqual(page.completedResourcePrefixes,['model/'])
  assert.ok(page.observations.every(p=>p.observedAt===received&&!p.periodStart&&!p.resetAt))
  assert.ok(!JSON.stringify(page).includes('private'))
  assert.deepEqual(await mapCostRecords('siliconflow','fixture',page.observations),[])
})
test('SiliconFlow wallet absence, non-USD overrides and error envelopes leave independently readable inventory intact',async()=>{
  for(const value of [null,{...wallet,code:'20000'},{...wallet,partial:true},{...wallet,data:{...wallet.data,totalBalance:null}},
    {...wallet,data:{...wallet.data,currency:'CNY'}},{...wallet,data:{...wallet.data,balance:5}},{...wallet,status:false}]){
    const page=await collectSiliconflowPage(m,credentials,at,fetcher(value,{object:'list',data:[]}))
    assert.equal(page.error,'invalid_response')
    assert.deepEqual(page.observations.map(p=>[p.metricId,p.value]),[['siliconflow.visible_model_count','0']])
    assert.ok(!page.refreshMetricIds?.includes('siliconflow.total_balance'))
    assert.deepEqual(page.resources,[])
    assert.deepEqual(page.completedResourcePrefixes,['model/'])
  }
})
test('SiliconFlow distinguishes retirement, zero, partial inventories, rate limits and denied reads',async()=>{
  const zero={...wallet,data:{totalBalance:'0',chargeBalance:'0',balance:'0'}}
  for(const bad of [{object:'list',data:[models.data[0],models.data[0]]},{object:'list',data:[],has_more:true},
    {object:'list',data:[{id:'private',object:'activity'}]},{object:'list',data:[{id:'../fake',object:'model'}]},
    {object:'list',data:[{id:'private@example.invalid',object:'model'}]},new Response(null,{status:429,headers:{'retry-after':'45'}})]){
    const page=await collectSiliconflowPage(m,credentials,at,fetcher(zero,bad))
    assert.ok(page.error)
    assert.equal(page.observations.length,3)
    assert.ok(page.observations.every(p=>p.value==='0'))
    assert.ok(!page.refreshMetricIds?.includes('siliconflow.visible_model_count'))
    assert.equal(page.completedResourcePrefixes,undefined)
    assert.equal(page.resources,undefined)
    if(bad instanceof Response)assert.ok(page.retryAt)
  }
  const gone=await collectSiliconflowPage(m,credentials,at,fetcher(new Response(null,{status:410})))
  assert.equal(gone.observations.length,2)
  assert.ok(gone.sources?.some(s=>s.id==='siliconflow-international-wallet'&&s.status==='unavailable'))
  await assert.rejects(collectSiliconflowPage(m,credentials,at,fetcher(new Response(null,{status:401}),new Response(null,{status:403}))),{code:'unauthorized'})
})
test('SiliconFlow retains independently authorized model inventory and records each receipt instant',async()=>{
  const denied=await collectSiliconflowPage(m,credentials,at,fetcher(new Response(null,{status:401})))
  assert.deepEqual(denied.sources?.map(({status,error})=>[status,error]),[['unavailable','unauthorized'],['available',undefined]])
  assert.deepEqual(denied.refreshMetricIds,['siliconflow.visible_model_count','siliconflow.model_listed'])
  const times=[at,received]
  const page=await collectSiliconflowPage(m,credentials,at,fetcher(),()=>times.shift()!)
  assert.deepEqual(new Set(page.observations.map(item=>item.observedAt)),new Set([at,received]))
  assert.ok(page.observations.slice(0,3).every(item=>item.observedAt===page.observations[0]!.observedAt))
  assert.notEqual(page.observations[3]!.observedAt,page.observations[0]!.observedAt)
})
test('SiliconFlow bounds a complete unfiltered catalog and rejects unpublished continuation formats',async()=>{
  const list=(n:number)=>({object:'list',data:Array.from({length:n},(_,i)=>({id:'Pro/org/model-'+i,object:'model'}))})
  const good=await collectSiliconflowPage(m,credentials,at,fetcher(wallet,list(2000)))
  assert.equal(good.resources?.length,2000)
  assert.equal(good.observations.find(p=>p.metricId==='siliconflow.visible_model_count')?.value,'2000')
  assert.equal(good.resources?.[0]?.id,'model/Pro/org/model-0')
  for(const body of [list(2001),{...list(3),pagination:{nextPage:2}},{...list(0),truncated:true}]){
    const page=await collectSiliconflowPage(m,credentials,at,fetcher(wallet,body))
    assert.equal(page.error,'invalid_response')
    assert.equal(page.resources,undefined)
    assert.equal(page.completedResourcePrefixes,undefined)
    assert.equal(page.observations.length,3)
  }
})
