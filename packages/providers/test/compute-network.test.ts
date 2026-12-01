import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {computeBalance,computeModels} from '../compute_network/data.ts'

const raw=(v:unknown)=>parseLosslessJson(JSON.stringify(v))
const balance={object:'balance',credits:12500,usd:12.50,total_deposited:20000,total_spent:7500}
const price={type:'per_token',usd_per_m_input:0.15,usd_per_m_output:0.90}
const model={object:'model',id:'qwen3.8-27b-uncensored',available:false,pricing:price}
const models=(...data:unknown[])=>raw({object:'list',data})
test('Compute uses the owning account’s native USD valuation and cumulative credits independently',()=>{
 const points=computeBalance(raw(balance))
 assert.deepEqual(points.map(p=>[p[0],p[1]]),[['usd_balance','12.5'],['remaining_credits','12500'],['deposited_credits','20000'],['spent_credits','7500']])
 assert.deepEqual(computeBalance(raw({object:'balance',credits:0})).map(p=>[p[0],p[1]]),[['remaining_credits','0']])
 const precise=computeBalance(parseLosslessJson('{"object":"balance","usd":0.12345678901234567891,"total_spent":9007199254740993}'))
 assert.deepEqual(precise.map(p=>p[1]),['0.12345678901234567891','9007199254740993'])
 assert.ok(points.every(p=>!p[2]?.reportedDate&&!p[2]?.periodStart))
 for(const r of [{...balance,error:{message:'private'}},{...balance,credits:'12500'},{...balance,total_spent:-1},{...balance,hasNextPage:true},{object:'balance'}])assert.throws(()=>computeBalance(raw(r)))
})
test('Compute validates catalog identity, keeps actual availability, and reads explicit USD per million tokens at source precision',()=>{
 const p=computeModels(models(model,{id:'c0mpute-swarm',available:true,pricing:{type:'unknown'}}))
 assert.equal(p.find(m=>m[0]==='catalog_model_count')?.[1],'2')
 assert.equal(p.find(m=>m[0]==='model_available')?.[1],'0')
 assert.deepEqual(p.filter(m=>m[2]?.currency).map(m=>[m[0],m[1],m[2]?.currency,m[2]?.resourceId]),[
  ['model_input_price_per_million_tokens','0.15','USD','model/'+model.id],['model_output_price_per_million_tokens','0.9','USD','model/'+model.id]])
 assert.deepEqual(computeModels(models()).map(m=>[m[0],m[1]]),[['catalog_model_count','0']])
 for(const v of [models(model,model),raw({object:'list',data:[model],has_more:true}),models({...model,available:'yes'}),models({...model,pricing:{...price,usd_per_m_input:-1}}),models({...model,id:'private@example.org'})])
  assert.throws(()=>computeModels(v))
 const noPrice=computeModels(models({id:'c0mpute-pro'}));assert.equal(noPrice.length,1)
 const exact=computeModels(parseLosslessJson('{"object":"list","data":[{"id":"c0mpute-pro","pricing":{"type":"per_token","usd_per_m_input":0,"usd_per_m_output":0.12345678901234567891}}]}'))
 assert.deepEqual(exact.filter(m=>m[2]?.currency).map(m=>m[1]),['0','0.12345678901234567891'])
 assert.throws(()=>computeModels(models({...model,id:'sk-c0mpute-private'})))
 assert.throws(()=>computeModels(models(...Array.from({length:257},(_,i)=>({id:'model-'+i})))),{code:'response_too_large'})
})

import {collectProviderHistory,collectProviderPage,providerHistoryCadence} from '../src/index.ts'
const key={apiKey:'sk-c0mpute-synthetic-fixture'},at='2026-11-27T12:00:00.000Z'
function fixture(calls:string[],override:(path:string)=>Response|undefined=()=>undefined):typeof fetch{
 return async(input,init)=>{
  const u=new URL(String(input));calls.push(u.pathname)
  assert.equal(u.origin,'https://api.compute.tech');assert.equal(u.search,'')
  assert.equal(init?.method,'GET');assert.equal(init.redirect,'manual')
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+key.apiKey)
  const changed=override(u.pathname);if(changed)return changed
  if(u.pathname==='/v1/balance')return Response.json(balance)
  assert.equal(u.pathname,'/v1/models')
  return Response.json({object:'list',data:[{...model,owned_by:'private-worker',provider_metadata:{email:'private@example.invalid'}}]})
 }
}
test('Compute snapshot keeps account and model observations separate and never calls a workload or historical route',async()=>{
 const calls:string[]=[],receipt='2026-11-27T12:00:05Z'
 const p=await collectProviderPage('compute_network',key,at,undefined,fixture(calls),()=>receipt)
 assert.deepEqual([...calls].sort(),['/v1/balance','/v1/models'])
 assert.equal(p.sources?.filter(s=>s.status==='available').length,2)
 assert.deepEqual(p.refreshMetricIds,[]);assert.ok(p.refreshResourceMetrics?.some(r=>r.resourceId==='model'&&r.descendants))
 assert.ok(p.observations.every(o=>o.observedAt==='2026-11-27T12:00:05.000Z'&&o.kind!=='cost'&&!o.periodStart&&!o.periodEnd&&!o.reportedDate))
 assert.ok(p.observations.filter(o=>o.resourceId.startsWith('model/')).every(o=>o.coverage==='resource'))
 assert.doesNotMatch(JSON.stringify(p),/private-worker|private@example|synthetic-fixture/)
 assert.equal(providerHistoryCadence('compute_network'),undefined)
 assert.deepEqual((await collectProviderHistory('compute_network',key,'2026-11-26',at,fixture(calls))).observations,[])
 await assert.rejects(collectProviderPage('compute_network',key,at,'2',fixture(calls)),{code:'unsupported_cursor'})
 assert.equal(calls.length,2)
})
test('Compute denies invalid account credentials and isolates model errors, 402 and 429 without inventing balances',async()=>{
 const expired=fixture([],path=>path==='/v1/balance'?new Response(null,{status:401}):undefined)
 await assert.rejects(collectProviderPage('compute_network',key,at,undefined,expired),{code:'unauthorized'})
 const denied=await collectProviderPage('compute_network',key,at,undefined,fixture([],p=>p==='/v1/balance'?new Response(null,{status:402}):undefined))
 assert.ok(denied.error&&denied.observations.every(o=>o.resourceId!=='account'))
 const limited=await collectProviderPage('compute_network',key,at,undefined,fixture([],p=>p==='/v1/models'?new Response(null,{status:429,headers:{'Retry-After':'10'}}):undefined))
 assert.equal(limited.error,'rate_limited');assert.ok(limited.retryAt)
 assert.equal(limited.observations.length,4);assert.equal(limited.refreshResourceMetrics,undefined)
 const malformed=await collectProviderPage('compute_network',key,at,undefined,fixture([],p=>p==='/v1/models'?new Response('{"object":"list","data":[],"data":[]}'):undefined))
 assert.equal(malformed.error,'invalid_response');assert.equal(malformed.observations.length,4)
})
