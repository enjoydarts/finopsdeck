import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const auth={apiKey:'apikey-test-fixture'}, now='2026-12-01T01:00:00.000Z'
const date='2026-11-30', next='2026-12-01'
const money=(value='0.000000')=>({value,currency:'usd'})
const grant={status:'active',granted:money('108.000000'),used:money('8.000000'),remaining_overdraft:money('100.000000'),overdrawn:money()}
const balance={object:'balance',scope:'account',account:{id:'acc_123',name:'private company',type:'team'},request_id:'req_test',
  available:money('21.123456'),cash:money('20.000000'),bonus:money('1.123456'),subscription_bonus:money(),frozen:money('2.000000'),credit_grant:grant}
const tokens={input:100,output:20,total:120,cache_creation:0,cache_creation_1h:0,cache_read:4,input_image:8,output_image:0}
const qty={requests:5,tokens,images:{count:1},video:{seconds:7}}
const grouped={model:{id:'org/model-1',name:'public model',type:'text',status:'active'},source:{type:'api_key'},
  api_key:{id:'ak_test123',name:'private key name',redacted:'secret fragment',status:'active'}}
const span=(day:string)=>new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString().slice(0,10)
function report(usage:boolean,detail:boolean,day=date) {
  const type=usage?'usage':'model_cost'
  return {object:'list',scope:'account',request_id:'req_test',has_more:false,next_page:null as string|null,data:[{object:type+'.bucket',date:day,
    start_at:day+'T00:00:00Z',end_at:span(day)+'T00:00:00Z',covered_until:span(day)+'T00:00:00Z',partial:false,
    results:[{object:type+'.result',...(detail?grouped:{}),...(usage?{usage:qty}:{amount:money('3.123456')})}]}]}
}
type Handler=(url:URL,body:ReturnType<typeof report>)=>unknown
function reader(change?:Handler,wallet:unknown=balance,day=date):typeof fetch {
  return async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://api.atlascloud.ai'); assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+auth.apiKey)
    if(url.pathname==='/public/v1/balance') return wallet instanceof Response?wallet:Response.json(wallet)
    assert.ok(['/public/v1/model-usage','/public/v1/model-costs'].includes(url.pathname))
    assert.equal(url.searchParams.get('scope'),'account'); assert.equal(url.searchParams.get('start_date'),day)
    assert.equal(url.searchParams.get('end_date'),span(day))
    const groups=url.searchParams.getAll('group_by[]'); if(groups.length) assert.deepEqual(groups,['model','api_key'])
    const initial=report(url.pathname.endsWith('usage'),!!groups.length,day)
    const body=change ? change(url,initial) : initial
    return body instanceof Response?body:Response.json(body)
  }
}
const collect=(change?:Handler,wallet?:unknown)=>collectProviderPage('atlas_cloud',auth,now,undefined,reader(change,wallet))
test('Atlas Cloud separates named account, model and key reports, funding and exact usage',async()=>{
  const page=await collect()
  assert.equal(page.error,undefined)
  assert.deepEqual(page.sources?.map(s=>s.id).sort(),['atlas-account-costs','atlas-account-usage','atlas-balance','atlas-model-key-costs','atlas-model-key-usage'])
  assert.equal(page.observations.find(p=>p.metricId==='atlas_cloud.daily_model_cost')?.costEvidence?.billingAccountId,'acc_123')
  assert.ok(page.observations.filter(p=>p.metricId!=='atlas_cloud.daily_model_cost').every(p=>!p.costEvidence?.billingAccountId))
  const records=await mapCostRecords('atlas_cloud','connection',page.observations)
  assert.deepEqual(records.map(r=>[r.reportedCost,r.billedCost,r.effectiveCost]),[['3.123456',null,null]])
  assert.ok(page.observations.some(p=>p.metricId==='atlas_cloud.credit_line_granted' && p.value==='108'))
  assert.ok(page.observations.some(p=>p.metricId==='atlas_cloud.daily_video_seconds' && p.value==='7'))
  assert.ok(page.observations.some(p=>p.metricId==='atlas_cloud.daily_model_key_image_input_tokens' && p.resourceId.includes('ak_test123') && p.value==='8'))
  assert.doesNotMatch(JSON.stringify(page),/private company|secret fragment|private key name|apikey-test-fixture/)
})

const isDetail=(url:URL)=>url.searchParams.has('group_by[]')
const isCost=(url:URL)=>url.pathname.endsWith('costs')
test('Atlas Cloud validates exact monetary shapes, line reporting and permission outcomes independently',async()=>{
  for(const broken of [{...balance,scope:'self'},{...balance,account:{name:'x',type:'team'}},{...balance,cash:money('1.23')},
    {...balance,bonus:{value:1,currency:'usd'}},{...balance,available:{value:'1.000000',currency:'eur'}},
    {...balance,frozen:null},{...balance,credit_grant:{...grant,used:undefined}}]){
    const page=await collect(undefined,broken)
    assert.equal(page.error,'invalid_response');assert.ok(!page.observations.some(r=>r.metricId.endsWith('_balance')))
    assert.ok(page.observations.some(r=>r.metricId==='atlas_cloud.daily_model_cost'))
  }
  for(const [status,error] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[500,'upstream_error'],[206,'invalid_response']] as const){
    const page=await collect((url,p)=>isCost(url)&&!isDetail(url)?new Response(null,{status,headers:{'retry-after':'60'}}):p)
    assert.ok(page.sources?.some(s=>s.id==='atlas-account-costs' && s.error===error));assert.ok(page.observations.some(r=>r.metricId==='atlas_cloud.daily_model_key_cost'))
  }
  const linked=await collect((url,body)=>isCost(url)&&!isDetail(url) ?
    Response.json(body,{headers:{link:'</public/v1/model-costs?page=2>; rel="alternate next"'}}) : body)
  assert.equal(linked.sources?.find(s=>s.id==='atlas-account-costs')?.error,'invalid_response')
  assert.ok(!linked.observations.some(r=>r.metricId==='atlas_cloud.daily_model_cost'))
  const exact=await collect(undefined,{...balance,cash:money('-1234567890123456.123456')})
  assert.equal(exact.observations.find(p=>p.metricId==='atlas_cloud.cash_balance')?.value,'-1234567890123456.123456')
  const denied=await collect(undefined,new Response(null,{status:403}))
  const unlinked=denied.observations.find(p=>p.metricId==='atlas_cloud.daily_model_cost')
  assert.equal(unlinked?.value,'3.123456'); assert.equal(unlinked?.costEvidence?.billingAccountId,undefined)
})

test('Atlas Cloud excludes incomplete, wrongly attributed and submillisecond-misaligned account buckets',async()=>{
  const edits:((p:ReturnType<typeof report>)=>unknown)[]=[p=>({...p,scope:'self'}),p=>({...p,next_page:undefined}),
    p=>({...p,has_more:true,next_page:'more'}),p=>({...p,data:[{...p.data[0],partial:true}]}),
    p=>({...p,data:[{...p.data[0],date:next}]}),p=>({...p,data:[{...p.data[0],covered_until:next+'T00:00:00.000000001Z'}]}),
    p=>({...p,data:[{...p.data[0],start_at:date+'T00:00:00+01:00'}]}),
    p=>({...p,data:[{...p.data[0],results:[{...p.data[0]!.results[0],...grouped}]}]}),
    p=>({...p,data:[{...p.data[0],results:[...p.data[0]!.results,...p.data[0]!.results]}]})]
  for(const edit of edits){
    const p=await collect((url,ordinary)=>isCost(url)&&!isDetail(url)?edit(ordinary):ordinary)
    assert.equal(p.error,'invalid_response');assert.ok(!p.observations.some(r=>r.metricId==='atlas_cloud.daily_model_cost'))
    assert.ok(p.observations.some(r=>r.metricId==='atlas_cloud.available_balance'))
  }
})

test('Atlas Cloud preserves explicit zero, null native families, older closed days and source-specific absence',async()=>{
  const old='2025-11-30'
  const page=await collectProviderHistory('atlas_cloud',auth,old,now,reader((url,p)=>{
    if(isDetail(url))return {...p,data:[]}
    const b=p.data[0]!
    return {...p,data:[{...b,results:[isCost(url)?{object:'model_cost.result',amount:money()}:
      {object:'usage.result',usage:{requests:0,tokens:null,images:null,video:null}}]}]}
  },balance,old))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(r=>[r.metricId,r.value,r.periodStart,r.periodEnd]),[
    ['atlas_cloud.daily_model_cost','0',old+'T00:00:00.000Z',span(old)+'T00:00:00.000Z'],
    ['atlas_cloud.daily_requests','0',old+'T00:00:00.000Z',span(old)+'T00:00:00.000Z']])
  assert.ok(page.sources?.some(s=>s.id==='atlas-model-key-costs'&&s.status==='no_data'))
  assert.equal(page.observations[0]?.costEvidence?.billingAccountId,'acc_123')
  assert.ok(!page.observations[1]?.costEvidence?.billingAccountId)
  const denied=await collectProviderHistory('atlas_cloud',auth,old,now,reader(undefined,new Response(null,{status:403}),old))
  assert.equal(denied.error,undefined)
  assert.equal(denied.observations.find(p=>p.metricId==='atlas_cloud.daily_model_cost')?.costEvidence?.billingAccountId,undefined)
  assert.ok(denied.sources?.some(s=>s.id==='atlas-balance'&&s.error==='unauthorized'))
  for(const usage of [{requests:'0',tokens:null,images:null,video:null},{...qty,images:{count:-1}},
    {...qty,tokens:{input:1}},{...qty,video:{seconds:0.5}},{...qty,video:undefined}]){
    const p=await collect((url,src)=>isCost(url)||isDetail(url)?src:{...src,data:[{...src.data[0],results:[{object:'usage.result',usage}]}]})
    assert.equal(p.error,'invalid_response');assert.ok(!p.observations.some(r=>r.metricId==='atlas_cloud.daily_requests'))
  }
})

test('Atlas Cloud walks complete pages with opaque cursors and keeps distinct model and key source identities',async()=>{
  let parts=0
  const page=await collect((url,p)=>{
    if(!isCost(url)||!isDetail(url))return p
    parts++
    if(!url.searchParams.has('page'))return {...p,has_more:true,next_page:'opaque+/=:%'}
    assert.equal(url.searchParams.get('page'),'opaque+/=:%')
    return {...p,data:[{...p.data[0],results:[...['console','website'].map(type=>({object:'model_cost.result',
      model:grouped.model,api_key:null,source:{type},amount:money('1.500000')}))]}]}
  })
  assert.equal(page.error,undefined);assert.equal(parts,2)
  assert.deepEqual(page.observations.filter(p=>p.metricId==='atlas_cloud.daily_model_key_cost').map(p=>p.resourceId),
    ['model-key/text/org%2Fmodel-1/key/ak_test123/source/api_key','model-key/text/org%2Fmodel-1/no-key/source/console','model-key/text/org%2Fmodel-1/no-key/source/website'])
  for(const variant of ['duplicate','repeated','unsafe key','exhausted','permission','oversized cursor','false terminal']){
    let calls=0
    const p=await collect((url,src)=>{
      if(!isDetail(url)||!isCost(url))return src
      calls++
      if(variant==='unsafe key')return {...src,data:[{...src.data[0],results:[{...grouped,object:'model_cost.result',api_key:{id:'apikey-private-token'},amount:money()}]}]}
      if(variant==='oversized cursor')return {...src,has_more:true,next_page:'s'.repeat(2049)}
      if(variant==='false terminal')return {...src,has_more:false,next_page:'cursor'}
      if(calls===1)return {...src,has_more:true,next_page:'page1'}
      if(variant==='permission')return new Response(null,{status:403})
      if(variant==='duplicate')return src
      return {...src,has_more:true,next_page:variant==='repeated'?'page1':'page'+calls}
    })
    assert.ok(p.sources?.some(s=>s.id==='atlas-model-key-costs'&&s.status==='unavailable'),variant)
    assert.ok(!p.observations.some(r=>r.metricId==='atlas_cloud.daily_model_key_cost'),variant)
    assert.ok(p.observations.some(r=>r.metricId==='atlas_cloud.daily_model_cost'),variant)
    if(variant==='exhausted')assert.equal(calls,3)
  }
})

test('Atlas Cloud prevents management keys, public identifiers and unreviewed routes reaching the transport',async()=>{
  const {createProviderHttp}=await import('../../plugin-sdk/src/http.ts')
  const {findProvider}=await import('../src/catalog.ts')
  const manifest=findProvider('atlas_cloud')!
  const network:typeof fetch=async()=>assert.fail('Unexpected network request')
  for(const apiKey of ['mgmt-example','ak_public']){
    assert.throws(()=>createProviderHttp(manifest,{path:'/public/v1/balance',auth:'bearer'},{apiKey},network),{code:'invalid_credentials'})
  }
  const path='/public/v1/model-costs?scope=account&group_by[]=model&group_by[]=api_key'
  const window='previous_utc_day_start_end_snake_dates' as const
  assert.throws(()=>createProviderHttp(manifest,{path:path+'&extra=1',auth:'bearer',window,pageParameter:'page'},auth,network,50,now),{code:'invalid_manifest'})
  const http=createProviderHttp(manifest,{path,auth:'bearer',window,pageParameter:'page'},auth,network,50,now)
  for(const cursor of [2,'a\nb',''])await assert.rejects(http.get(cursor),{code:'unsupported_cursor'})
  const linked=await collect((url,p)=>isCost(url)&&!isDetail(url)?Response.json(p,{headers:{link:'</unexpected>; rel="next"'}}):p)
  assert.ok(linked.sources?.some(s=>s.id==='atlas-account-costs' && s.error==='invalid_response'))
})
