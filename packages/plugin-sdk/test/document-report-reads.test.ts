import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp,type Endpoint,type Manifest} from '../src/index.ts'

function manifest(id:string,origin:string):Manifest {
  return {id,name:id,version:'1.0.0',sdkVersion:'1',category:'developer_tools',docsUrl:origin,
    verification:'fixture_tested',synthetic:false,capabilities:['usage'],allowedOrigins:[origin],connections:[],jobs:[],metrics:[],
    fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true}]}
}
const cloud=manifest('cloudconvert','https://api.cloudconvert.com')
const convert=manifest('convertapi','https://v2.convertapi.com')
const pdf=manifest('pdfco','https://api.pdf.co')
const credential={apiKey:'doc-fixture-token'}
const date='2026-03-01'

test('document providers keep tokens on fixed, bounded read routes',async()=>{
  const requests:[string,string|null,string|null][]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.body,undefined)
    const headers=new Headers(init?.headers)
    requests.push([String(input),headers.get('authorization'),headers.get('x-api-key')])
    return Response.json({})
  }
  for(const [provider,endpoint] of [
    [cloud,{auth:'cloudconvert-report-read',path:'/v2/tasks',cloudConvertPage:6}],
    [convert,{auth:'convertapi-report-read',path:'/user/statistic',convertapiDate:date}],
    [pdf,{auth:'pdfco-report-read',path:'/v1/account/credit/balance'}]
  ] as const) {
    const client=createProviderHttp(provider,endpoint,credential,fetcher)
    await assert.rejects(client.get('unissued'),{code:'unsupported_cursor'})
    await client.get()
    await assert.rejects(client.get(),{code:'unsupported_cursor'})
  }
  assert.deepEqual(requests,[
    ['https://api.cloudconvert.com/v2/tasks?per_page=100&page=6','Bearer doc-fixture-token',null],
    ['https://v2.convertapi.com/user/statistic?startDate=2026-02-28&endDate=2026-03-02','Bearer doc-fixture-token',null],
    ['https://api.pdf.co/v1/account/credit/balance',null,'doc-fixture-token']
  ])
})

test('document credentials reject mutations, input substitution, cross-host overrides and unverifiable transport',async()=>{
  const invalid:[Manifest,Endpoint][]=[
    [cloud,{auth:'bearer',path:'/v2/users/me'}],
    [cloud,{auth:'cloudconvert-report-read',path:'/v2/jobs',cloudConvertPage:7}],
    [cloud,{auth:'cloudconvert-report-read',path:'/v2/tasks',cloudConvertPage:1,emptyPost:true}],
    [cloud,{auth:'cloudconvert-report-read',path:'/v2/jobs?include=payload',cloudConvertPage:1}],
    [convert,{auth:'convertapi-report-read',path:'/user/statistic',convertapiDate:'2026-02-29'}],
    [convert,{auth:'convertapi-report-read',path:'/user/statistic',convertapiDate:date,nameSiloDate:date}],
    [pdf,{auth:'pdfco-report-read',path:'/v1/pdf/convert/to/html'}],
    [pdf,{auth:'pdfco-report-read',path:'/v1/account/credit/balance',origin:'https://example.invalid'}]
  ]
  for(const [provider,endpoint] of invalid)assert.throws(
    ()=>createProviderHttp(provider,endpoint,credential,async()=>assert.fail('unguarded request')),{code:'invalid_manifest'})
  for(const response of [Response.json({remainingCredits:0},{status:206}),
    Response.json({remainingCredits:0},{headers:{link:'</continuation>; rel="prev next"'}}),
    new Response('{"remainingCredits":5,"remainingCredits":0}',{headers:{'content-type':'application/json'}}),
    new Response(null,{status:204}),new Response(null,{status:303,headers:{location:'https://example.invalid'}})]){
    const client=createProviderHttp(pdf,{auth:'pdfco-report-read',path:'/v1/account/credit/balance'},credential,async()=>response)
    await assert.rejects(client.get(),{code:response.status===303?'upstream_error':'invalid_response'})
  }
})
