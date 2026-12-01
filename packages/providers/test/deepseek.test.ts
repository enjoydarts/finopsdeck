import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {collectDeepseekPage} from '../deepseek/adapter.ts'
import {deepseekMetrics} from '../deepseek/definition.ts'
import type {Manifest} from '../../plugin-sdk/src/index.ts'

const base=findProvider('deepseek')!
const manifest:Manifest={...base,metrics:deepseekMetrics.map(([key,unit,kind])=>({id:'deepseek.'+key,unit,kind})),
  jobs:[{...base.jobs[0]!,maxRequests:12}]}
const at='2026-12-01T01:00:00Z',receipt='2026-12-01T01:00:05.000Z'
const wallet={is_available:false,balance_infos:[{currency:'USD',total_balance:'-0.000000000000000001',granted_balance:'0',topped_up_balance:'-0.000000000000000001'},
  {currency:'CNY',total_balance:'9007199254740993.000001',granted_balance:'0.000001',topped_up_balance:'9007199254740993'}]}
const models={object:'list',data:[{id:'deepseek-flash',object:'model',owned_by:'deepseek',context_window:1048576,max_output_tokens:393216},
  {id:'deepseek-v4-pro',object:'model',owned_by:'deepseek'}]}
const noFiles={object:'list',data:[],has_more:false}
function read(balance:unknown,catalog:unknown,calls:string[]=[],files:(after:string|null)=>unknown=()=>noFiles):typeof fetch {
  return async(input,init)=>{
    const url=new URL(String(input))
    calls.push(url.pathname)
    assert.equal(url.origin,'https://api.deepseek.com')
    if(url.pathname==='/files'){
      assert.equal(url.searchParams.get('limit'),'1000')
      assert.equal(url.searchParams.get('order'),'asc')
    }else assert.equal(url.search,'')
    assert.ok(['/files','/models','/user/balance'].includes(url.pathname))
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer example')
    const body=url.pathname==='/files'?files(url.searchParams.get('after')):url.pathname==='/models'?catalog:balance
    return body instanceof Response?body:Response.json(body)
  }
}
const collect=(balance:unknown,catalog:unknown,calls?:string[])=>collectDeepseekPage(manifest,{apiKey:'example'},at,
  read(balance,catalog,calls),undefined,()=>receipt)
test('DeepSeek returns two distinct balance currencies, source eligibility and the exact visible model capacities',async()=>{
  const calls:string[]=[]
  const p=await collect(wallet,models,calls)
  assert.deepEqual(calls.sort(),['/files','/models','/user/balance'])
  assert.equal(p.error,undefined)
  assert.ok(p.observations.every(x=>x.observedAt===receipt&&!x.periodStart&&!x.periodEnd&&!x.costEvidence&&x.kind!=='cost'))
  assert.deepEqual(p.observations.filter(x=>x.metricId==='deepseek.total_balance').map(x=>[x.currency,x.value]),
    [['USD','-0.000000000000000001'],['CNY','9007199254740993.000001']])
  assert.deepEqual(p.observations.filter(x=>x.metricId==='deepseek.balance_available').map(x=>[x.value,x.resourceId,x.currency]),
    [['0','account',undefined]])
  assert.deepEqual(p.observations.filter(x=>x.resourceId==='model/deepseek-flash').map(x=>[x.metricId,x.value]),
    [['deepseek.model_listed','1'],['deepseek.model_context_window_tokens','1048576'],['deepseek.model_max_output_tokens','393216']])
  assert.deepEqual(p.observations.filter(x=>x.resourceId==='model/deepseek-v4-pro').map(x=>x.metricId),['deepseek.model_listed'])
  assert.ok(p.observations.filter(x=>x.unit==='tokens').every(x=>x.kind==='gauge'))
  assert.equal(p.observations.find(x=>x.metricId==='deepseek.visible_models')?.value,'2')
})
test('DeepSeek treats optional wallet fields separately and never substitutes zero for absent money',async()=>{
  const p=await collect({balance_infos:[{currency:'USD',granted_balance:'0'},{currency:'CNY',total_balance:'13',granted_balance:'9'}]},models)
  assert.deepEqual(p.observations.filter(x=>x.unit==='money').map(x=>[x.metricId,x.currency,x.value]),
    [['deepseek.granted_balance','USD','0'],['deepseek.total_balance','CNY','13'],['deepseek.granted_balance','CNY','9']])
  assert.ok(!p.observations.some(x=>x.metricId==='deepseek.balance_available'))
  const refreshed=p.refreshResourceMetrics?.find(x=>x.resourceId==='account')
  assert.deepEqual(refreshed?.metricIds,['deepseek.granted_balance'])
  const empty=await collect({is_available:false,balance_infos:[]},{object:'list',data:[]})
  assert.ok(!empty.observations.some(x=>x.unit==='money'))
  assert.deepEqual(empty.observations.map(p=>p.value),['0','0','0','0'])
  const statusOnly=await collect({is_available:true},models)
  assert.deepEqual(statusOnly.refreshResourceMetrics?.find(x=>x.resourceId==='account')?.metricIds,['deepseek.balance_available'])
})
const file=(suffix:string,bytes:number,created_at:number,purpose='user_data')=>({
  object:'file',id:'file-api-'+suffix,bytes,created_at,filename:'PRIVATE-METADATA.txt',purpose
})
const filePage=(rows:ReturnType<typeof file>[],more:boolean)=>({object:'list',data:rows,has_more:more,
  first_id:rows[0]?.id,last_id:rows.at(-1)?.id})
async function filesPage(files:(after:string|null)=>unknown,calls:string[]=[]){
  return collectDeepseekPage(manifest,{apiKey:'example'},at,read(wallet,models,calls,files))
}
test('DeepSeek file totals require terminal pagination, preserve native purposes and retain only aggregates',async()=>{
  const a=file('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',17,101),b=file('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,101,'text_recognition')
  const visits:(string|null)[]=[]
  const result=await filesPage(after=>{
    visits.push(after)
    return after===null?filePage([a],true):filePage([b],false)
  })
  assert.deepEqual(visits,[null,a.id])
  assert.deepEqual(result.observations.filter(p=>p.metricId==='deepseek.listed_files').map(p=>[p.resourceId,p.value]),
    [['account','2'],['file-purpose/user_data','1'],['file-purpose/text_recognition','1']])
  assert.deepEqual(result.observations.filter(p=>p.metricId==='deepseek.listed_file_bytes').map(p=>[p.resourceId,p.value]),
    [['account','17'],['file-purpose/user_data','17'],['file-purpose/text_recognition','0']])
  for(const privateValue of [a.id,b.id,a.filename])assert.ok(!JSON.stringify(result).includes(privateValue))
  const empty=await filesPage(()=>noFiles)
  assert.deepEqual(empty.observations.filter(p=>p.metricId==='deepseek.listed_files').map(p=>[p.resourceId,p.value]),[['account','0']])
})
test('DeepSeek incomplete, repeated or contradictory file pages cannot refresh current storage totals',async()=>{
  const a=file('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',9,123),b=file('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',8,125)
  const badPages=[filePage([a],false),filePage([],false),filePage([{...b,created_at:122}],false),
    {...filePage([b],false),last_id:a.id},{...filePage([b],false),last_id:null},{...filePage([b],false),next_page:4},filePage([{...b,bytes:-2}],false),
    filePage([{...b,purpose:'unknown'}],false),new Response(null,{status:403})]
  for(const last of badPages){
    const result=await filesPage(after=>after?last:filePage([a],true))
    assert.ok(result.error)
    assert.ok(!result.observations.some(p=>p.metricId==='deepseek.listed_file_bytes'))
    assert.ok(!result.refreshMetricIds?.includes('deepseek.listed_files'))
    assert.ok(result.observations.some(p=>p.metricId==='deepseek.total_balance'))
  }
  let pages=0
  const overflow=await filesPage(()=>filePage([file((++pages).toString(16).padStart(32,'0'),1,123)],true))
  assert.equal(pages,10)
  assert.equal(overflow.error,'invalid_response')
  assert.ok(!overflow.observations.some(p=>p.metricId==='deepseek.listed_files'))
})
test('DeepSeek can read the published 10,000-file limit and accepts a terminal page without optional cursor fields',async()=>{
  let offset=0
  const result=await filesPage(after=>{
    assert.equal(after,offset?'file-api-'+String(offset).padStart(32,'0'):null)
    const data=Array.from({length:1000},()=>file(String(++offset).padStart(32,'0'),100,125))
    return {object:'list',data,has_more:offset<10000}
  })
  assert.equal(result.error,undefined)
  assert.deepEqual(result.observations.filter(x=>x.resourceId==='account'&&x.metricId.startsWith('deepseek.listed'))
    .map(x=>x.value),['10000','1000000'])
})
test('DeepSeek rejects malformed or incomplete sources and preserves the healthy sibling',async()=>{
  const first=wallet.balance_infos[0]!
  for(const balance of [{...wallet,next_cursor:'more'},{...wallet,balance_infos:[first,first]},
    {...wallet,balance_infos:[{...first,currency:'EUR'}]},{...wallet,is_available:1},
    {...wallet,balance_infos:[{...first,total_balance:1.25}]},{...wallet,balance_infos:[{...first,granted_balance:null}]},{}]){
    const p=await collect(balance,models)
    assert.equal(p.error,'invalid_response')
    assert.ok(!p.observations.some(x=>x.unit==='money'||x.metricId==='deepseek.balance_available'))
    assert.ok(p.observations.some(x=>x.metricId==='deepseek.visible_models'))
    assert.ok(!p.refreshResourceMetrics?.some(x=>x.metricIds.includes('deepseek.total_balance')))
  }
  const m=models.data[0]!
  for(const catalog of [{...models,has_more:true},{...models,data:[m,m]},
    {...models,data:[{...m,context_window:-1}]},{...models,data:[{...m,max_output_tokens:'500'}]},
    {...models,data:[{...m,id:'bad/path'}]}, {data:[]}]){
    const p=await collect(wallet,catalog)
    assert.equal(p.error,'invalid_response')
    assert.ok(!p.observations.some(x=>x.metricId==='deepseek.visible_models'))
    assert.ok(!p.refreshMetricIds?.includes('deepseek.model_context_window_tokens'))
    assert.ok(p.observations.some(x=>x.metricId==='deepseek.total_balance'))
  }
  const throttle=await collect(wallet,new Response(null,{status:429,headers:{'retry-after':'60'}}))
  assert.equal(throttle.error,'rate_limited')
  assert.ok(throttle.retryAt)
  await assert.rejects(collectDeepseekPage(manifest,{apiKey:'example'},at,async()=>assert.fail(),'unexpected'),{code:'unsupported_cursor'})
})
