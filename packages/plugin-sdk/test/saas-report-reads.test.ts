import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp,type Endpoint} from '../src/index.ts'
import {findProvider} from '../../providers/src/catalog.ts'

const at='2026-12-04T00:00:00.000Z'
const sumo=findProvider('sumologic')!, segment=findProvider('segment')!, algolia=findProvider('algolia')!
const sumoCredentials={site:'api.jp.sumologic.com',keyId:'fixture-id',apiKey:'fixture-sumo'}
const segmentCredentials={site:'eu1.api.segmentapis.com',apiKey:'fixture-segment'}
const noNetwork:typeof fetch=async()=>assert.fail('unsupported endpoint reached the network')
const children={path:'/api/v1/organizations/usages',auth:'basic'} as const
const calls={path:'/usage/api-calls/sources/daily',auth:'bearer',segmentRead:'source-api-calls',pageParameter:'cursor'} as const

test('reviewed SaaS routes keep credentials off arbitrary paths and hosts',()=>{
  for (const [provider,endpoint,credentials] of [
    [sumo,{path:'/api/v1/search/jobs',auth:'basic'},sumoCredentials],
    [sumo,{...children,json:()=>({startDate:'2000-01-01'})},sumoCredentials],
    [sumo,{...children,origin:'https://api.sumologic.com'},sumoCredentials],
    [segment,{...calls,path:calls.path+'?period=2026-01-01'},segmentCredentials],
    [segment,{...calls,segmentRead:'workspace-mtu'},segmentCredentials],
    [segment,{path:'/sources',auth:'bearer'},segmentCredentials],
    [algolia,{path:'/1/usage/records,unknown_metric',auth:'algolia'},{apiKey:'fixture-usage',applicationId:'TEST1'}]
  ] as const) assert.throws(()=>createProviderHttp(provider,endpoint as Endpoint,credentials,noNetwork,undefined,at),{code:'invalid_manifest'})
})

test('Sumo requests bind the read-only POST body and advance native scan cursors only',async()=>{
  const posting=createProviderHttp(sumo,children,sumoCredentials,async(input,init)=>{
    assert.equal(String(input),'https://api.jp.sumologic.com/api/v1/organizations/usages')
    assert.equal(init?.method,'POST')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.body,'{}')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('fixture-id:fixture-sumo'))
    return Response.json({data:[]})
  },undefined,at)
  await posting.get()
  await assert.rejects(posting.get(),{code:'unsupported_cursor'})
  const pages:URL[]=[]
  const reading=createProviderHttp(sumo,{auth:'basic',path:'/api/v1/budgets/usage',pageParameter:'cursor'},sumoCredentials,async input=>{
    pages.push(new URL(String(input)))
    return Response.json({data:[],...(pages.length===1?{next:'x+/=&'}:{})})
  },undefined,at)
  await assert.rejects(reading.get('x+/=&'),{code:'unsupported_cursor'})
  await reading.get()
  await assert.rejects(reading.get('other'),{code:'unsupported_cursor'})
  await reading.get('x+/=&')
  assert.deepEqual(pages.map(page=>Object.fromEntries(page.searchParams)),[{limit:'100'},{limit:'100',token:'x+/=&'}])
  await assert.rejects(reading.get('x+/=&'),{code:'unsupported_cursor'})
})

test('SaaS reads reject contradictory or partial transport metadata before processing a body',async()=>{
  for(const response of [Response.json({data:[]},{status:206}),
    Response.json({data:[]},{headers:{link:'</another-page>; rel="next"'}}),
    Response.json({data:[]},{headers:{'x-next-cursor':'another-page'}}),
    new Response('{"data":[],"data":[]}',{headers:{'content-type':'application/json'}})]) {
    const read=createProviderHttp(sumo,children,sumoCredentials,async()=>response,undefined,at)
    await assert.rejects(read.get(),{code:'invalid_response'})
  }
})

test('Segment repeats fixed filters for its cursor and asks for distinct report axes',async()=>{
  const urls:URL[]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    urls.push(new URL(String(input)))
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+segmentCredentials.apiKey)
    assert.equal(new Headers(init?.headers).get('accept'),'application/vnd.segment.v1+json')
    return Response.json({data:{pagination:{current:'MA==',...(urls.length===1?{next:'YStiLw=='}:{})}}})
  }
  const paged=createProviderHttp(segment,calls,segmentCredentials,fetcher,undefined,at)
  await paged.get()
  await assert.rejects(paged.get('spoofed'),{code:'unsupported_cursor'})
  await paged.get('YStiLw==')
  const events=createProviderHttp(segment,{path:'/events/volume',auth:'bearer',segmentRead:'source-event-volume',pageParameter:'cursor'} as Endpoint,segmentCredentials,fetcher,undefined,at)
  await events.get()
  assert.ok(urls.every(url=>url.origin==='https://eu1.api.segmentapis.com'))
  assert.deepEqual(urls.map(url=>Object.fromEntries(url.searchParams)),[
    {period:'2026-12-01','pagination.count':'1000'},
    {period:'2026-12-01','pagination.count':'1000','pagination.cursor':'YStiLw=='},
    {granularity:'DAY',startTime:'2026-12-03T00:00:00.000Z',endTime:'2026-12-04T00:00:00.000Z','pagination.count':'1000',groupBy:'source'}
  ])
})
