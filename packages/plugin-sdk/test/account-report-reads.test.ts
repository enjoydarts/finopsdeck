import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp,type Endpoint,type Manifest} from '../src/index.ts'

function manifest(id:string,origin:string,organization=false):Manifest{
  return {id,name:id,version:'1.0.0',sdkVersion:'1',category:'developer_tools',docsUrl:origin,
    verification:'fixture_tested',synthetic:false,capabilities:['usage'],allowedOrigins:[origin],connections:[],
    jobs:[{id:'snapshot',intervalSeconds:3600,minIntervalSeconds:300,maxRequests:16,capabilities:['usage']}],metrics:[],
    fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true},
      ...(organization?[{id:'organizationName',labelKey:'organizationName',kind:'text' as const,required:false}]:[])]}
}
const compute=manifest('compute_network','https://api.compute.tech')
const getblock=manifest('getblock','https://public-api.getblock.io')
const tavily=manifest('tavily','https://api.tavily.com',true)
const key={apiKey:'fixture-token'}
const dates='2026-12-01'
const owner={...key,organizationName:'開発チーム 株式会社'}

test('account reports pin native hosts, GET routes and closed-date report bodies',async()=>{
  const requests:[string,string|undefined,unknown][]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    const headers=new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer fixture-token')
    assert.equal(headers.has('x-project-id'),false)
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    requests.push([String(input),init?.method,init?.body?JSON.parse(String(init.body)):null])
    return Response.json({})
  }
  const reads:[Manifest,Endpoint,Record<string,string>][]=[
    [compute,{auth:'compute-network-report-read',path:'/v1/models'},key],
    [getblock,{auth:'getblock-report-read',path:'/api/v1/tokens',getblockOffset:200},key],
    [getblock,{auth:'getblock-report-read',path:'/api/v1/webhooks',getblockCursor:'native+/='},key],
    [getblock,{auth:'getblock-report-read',path:'/api/v1/webhooks/{id}/stats',getblockWebhook:'wh_AbCDeFGhij12'},key],
    [tavily,{auth:'tavily-report-read',path:'/usage'},owner],
    [tavily,{auth:'tavily-report-read',path:'/logs',tavilyDate:dates},owner],
    [tavily,{auth:'tavily-report-read',path:'/org-usage',tavilyDate:dates},owner]
  ]
  for(const [provider,endpoint,credentials] of reads){
    const read=createProviderHttp(provider,endpoint,credentials,fetcher)
    await assert.rejects(read.get('untrusted'),{code:'unsupported_cursor'})
    await read.get()
    await assert.rejects(read.get(),{code:'unsupported_cursor'})
  }
  assert.deepEqual(requests,[
    ['https://api.compute.tech/v1/models','GET',null],
    ['https://public-api.getblock.io/api/v1/tokens?limit=100&offset=200','GET',null],
    ['https://public-api.getblock.io/api/v1/webhooks?limit=200&cursor=native%2B%2F%3D','GET',null],
    ['https://public-api.getblock.io/api/v1/webhooks/wh_AbCDeFGhij12/stats','GET',null],
    ['https://api.tavily.com/usage','GET',null],
    ['https://api.tavily.com/logs','POST',{start_date:dates,end_date:dates,limit:1000,filter_by_api_key:false}],
    ['https://api.tavily.com/org-usage','POST',{organization_name:owner.organizationName,start_date:dates,end_date:dates}]
  ])
})

test('account reads reject writes, unaudited filters, unexpected cursor positions and unsafe organization input',()=>{
  const reads:[Manifest,Endpoint,Record<string,string>,string?][]=[
    [compute,{auth:'bearer',path:'/v1/balance'},key],
    [compute,{auth:'compute-network-report-read',path:'/v1/chat/completions'},key],
    [compute,{auth:'compute-network-report-read',path:'/v1/models?limit=30'},key],
    [getblock,{auth:'getblock-report-read',path:'/api/v1/tokens',getblockOffset:201},key],
    [getblock,{auth:'getblock-report-read',path:'/api/v1/tokens/{id}'},key],
    [getblock,{auth:'getblock-report-read',path:'/api/v1/webhooks/{id}/stats',getblockWebhook:'../internal'},key],
    [tavily,{auth:'tavily-report-read',path:'/logs',tavilyDate:'2025-02-29'},owner],
    [tavily,{auth:'tavily-report-read',path:'/org-usage',tavilyDate:dates},key,'invalid_credentials'],
    [tavily,{auth:'tavily-report-read',path:'/org-usage',tavilyDate:dates},{...key,organizationName:'A\nB'},'invalid_credentials'],
    [tavily,{auth:'tavily-report-read',path:'/org-usage',tavilyDate:dates,json:()=>({project_id:'single-project'})},owner],
    [tavily,{auth:'tavily-report-read',path:'/usage',tavilyDate:dates},owner]
  ]
  for(const [provider,endpoint,credentials,code] of reads)assert.throws(
    ()=>createProviderHttp(provider,endpoint,credentials,async()=>assert.fail('unguarded call')),{code:code??'invalid_manifest'})
})
