import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp,type Endpoint,type Manifest} from '../src/index.ts'

const manifest:Manifest={
  id:'aimlapi',name:'AI/ML API',sdkVersion:'1',version:'1.0.0',category:'ai',
  docsUrl:'https://docs.aimlapi.com/',verification:'fixture_tested',synthetic:false,
  capabilities:['balance','usage'],allowedOrigins:['https://api.aimlapi.com'],connections:[],jobs:[],metrics:[],
  fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true},
    {id:'managementKey',labelKey:'managementKey',kind:'secret',required:false}]
}
const credentials={apiKey:'primary-fixture',managementKey:'management-fixture'}
const auth='aimlapi-report-read' as const
const aimlapiDate='2026-11-30'

test('AI/ML API binds independent wallet and key analytics credentials to exact reviewed paths',async()=>{
  const observed:Array<[URL,string|null]>=[]
  const fetcher:typeof fetch=async(input,init)=>{
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.body,undefined)
    observed.push([new URL(String(input)),new Headers(init?.headers).get('authorization')])
    return Response.json({})
  }
  for(const endpoint of [
    {auth,path:'/v2/billing/detail'},
    {auth,path:'/v1/keys',aimlapiScope:'management'},
    {auth,path:'/v2/usage/detail',aimlapiDate},
    {auth,path:'/v2/usage/detail',aimlapiDate,aimlapiScope:'management',aimlapiKeyPrefix:'Ab12_i-F'}
  ] as const){
    const http=createProviderHttp(manifest,endpoint,credentials,fetcher)
    await http.get()
    await assert.rejects(http.get(),{code:'unsupported_cursor'})
  }
  assert.deepEqual(observed.map(([url,key])=>[url.pathname,key]),[['/v2/billing/detail','Bearer primary-fixture'],
    ['/v1/keys','Bearer management-fixture'],['/v2/usage/detail','Bearer primary-fixture'],['/v2/usage/detail','Bearer management-fixture']])
  assert.ok(observed.every(([url])=>url.origin==='https://api.aimlapi.com'))
  assert.deepEqual(Object.fromEntries(observed[3]![0].searchParams),{
    start:aimlapiDate+'T00:00:00.000Z',end:'2026-12-01T00:00:00.000Z',group_by:'day,model',tz:'UTC',key_prefix:'Ab12_i-F'
  })
})

test('ledger continuation accepts only the exact issued cursor and preserves all filters',async()=>{
  const read={auth,path:'/v2/billing/transactions',aimlapiDate,aimlapiLedger:'model-charges'} as const
  const requested:URL[]=[]
  const next='issued+/%='
  const http=createProviderHttp(manifest,read,credentials,async(input,init)=>{
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer primary-fixture')
    requested.push(new URL(String(input)))
    return Response.json({data:[],pagination:requested.length===1?{has_more:true,next_cursor:next}:{has_more:false,next_cursor:null}})
  })
  await assert.rejects(http.get(next),{code:'unsupported_cursor'})
  await http.get()
  await assert.rejects(http.get('unissued'),{code:'unsupported_cursor'})
  await http.get(next)
  await assert.rejects(http.get(next),{code:'unsupported_cursor'})
  const query={from:aimlapiDate+'T00:00:00.000Z',to:'2026-12-01T00:00:00.000Z',limit:'100',direction:'CHARGE',type:'MODEL_USAGE'}
  assert.deepEqual(requested.map(url=>Object.fromEntries(url.searchParams)),[query,{...query,cursor:next}])
})

test('AI/ML API rejects key egress, mutation, incompatible scopes and incomplete envelopes',async()=>{
  const invalid:Endpoint[]=[
    {auth,path:'/v2/billing/detail?email=example.invalid'},{auth:'bearer',path:'/v2/billing'},
    {auth,path:'/v2/billing',origin:'https://example.invalid'},{auth,path:'/v2/billing/detail',emptyPost:true},
    {auth,path:'/v1/keys'},{auth,path:'/v2/usage/detail',aimlapiDate,aimlapiKeyPrefix:'Aa12_i-F'},
    {auth,path:'/v2/usage/detail',aimlapiDate,aimlapiScope:'management',aimlapiKeyPrefix:'wrong-size'},
    {auth,path:'/v2/billing/transactions',aimlapiDate:'2026-02-29',aimlapiLedger:'movements'},
    {auth,path:'/v2/billing/transactions',aimlapiDate,aimlapiLedger:'movements',aimlapiScope:'management'}
  ]
  for(const endpoint of invalid){
    assert.throws(()=>createProviderHttp(manifest,endpoint,credentials,async()=>assert.fail('no permitted request')),
      {code:'invalid_manifest'})
  }
  for(const response of [
    Response.json({data:[],pagination:{has_more:false,next_cursor:'contradiction'}}),
    Response.json({data:[],pagination:{has_more:true,next_cursor:null}}),
    Response.json({data:[],pagination:{has_more:false,next_cursor:null}},{status:206}),
    Response.json({data:[],pagination:{has_more:false,next_cursor:null}},{headers:{link:'</second>; rel="next"'}}),
    new Response('{"data":[],"data":[],"pagination":{"has_more":false,"next_cursor":null}}',{headers:{'content-type':'application/json'}})
  ]) {
    const http=createProviderHttp(manifest,{auth,path:'/v2/billing/transactions',aimlapiDate,aimlapiLedger:'movements'},
      credentials,async()=>response)
    await assert.rejects(http.get(),{code:'invalid_response'})
  }
})
