import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp,JsonNumber,type Endpoint,type Manifest} from '../src/index.ts'

function manifest(id:string,origin:string):Manifest {
  return {id,name:id,category:'developer_tools',version:'1.0.0',sdkVersion:'1',docsUrl:origin,synthetic:false,
    verification:'fixture_tested',capabilities:['usage'],allowedOrigins:[origin],connections:[],metrics:[],
    jobs:[{id:'snapshot',intervalSeconds:3600,minIntervalSeconds:300,maxRequests:12,capabilities:['usage']}],
    fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true},...(id==='searchapi'?
      [{id:'zeroRetention',kind:'text' as const,labelKey:'zeroRetention',required:false}]:[])]}
}
const firecrawl=manifest('firecrawl','https://api.firecrawl.dev')
const searchapi=manifest('searchapi','https://www.searchapi.io')
const serpapi=manifest('serpapi','https://serpapi.com')
const key={apiKey:'fixture+/='}
const activityCursor=Buffer.from('2026-12-01 01:00:00:2f100f3e-f78b-43bf-b58d-2662c9f3f7b1').toString('base64url')
const range='bucket=daily&time_period_min=2026-11-30T00%3A00%3A00.000Z&time_period_max=2026-11-30T23%3A59%3A59.999Z'

test('search accounting GETs use fixed hosts, read paths, known inputs and exact JSON values',async()=>{
  const calls:unknown[]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.cache,'no-store')
    assert.equal(init?.body,undefined)
    calls.push([String(input),new Headers(init?.headers).get('authorization')])
    return new Response('{"value":9007199254740993}',{headers:{'content-type':'application/json'}})
  }
  const cases:[Manifest,Endpoint,Record<string,string>][]=[
    [firecrawl,{auth:'firecrawl-report-read',path:'/v2/team/credit-usage'},key],
    [firecrawl,{auth:'firecrawl-report-read',path:'/v2/team/credit-usage/historical',firecrawlRead:'daily_endpoint'},key],
    [firecrawl,{auth:'firecrawl-report-read',path:'/v2/team/activity',firecrawlCursor:activityCursor},key],
    [searchapi,{auth:'searchapi-report-read',path:'/api/v1/me'},key],
    [searchapi,{auth:'searchapi-report-read',path:'/api/v1/search_analytics',searchApiDate:'2026-11-30'},{...key,zeroRetention:'true'}],
    [serpapi,{auth:'serpapi-report-read',path:'/account.json'},key]
  ]
  for(const [provider,endpoint,credentials] of cases){
    const reader=createProviderHttp(provider,endpoint,credentials,fetcher)
    await assert.rejects(reader.get('not-a-reader-cursor'),{code:'unsupported_cursor'})
    assert.equal((await reader.get() as {value:JsonNumber}).value.source,'9007199254740993')
    await assert.rejects(reader.get(),{code:'unsupported_cursor'})
  }
  assert.deepEqual(calls,[
    ['https://api.firecrawl.dev/v2/team/credit-usage','Bearer fixture+/='],
    ['https://api.firecrawl.dev/v2/team/credit-usage/historical?bin=day&byEndpoint=true','Bearer fixture+/='],
    ['https://api.firecrawl.dev/v2/team/activity?limit=100&cursor='+activityCursor,'Bearer fixture+/='],
    ['https://www.searchapi.io/api/v1/me','Bearer fixture+/='],
    ['https://www.searchapi.io/api/v1/search_analytics?'+range+'&zero_retention=true','Bearer fixture+/='],
    ['https://serpapi.com/account.json?api_key=fixture%2B%2F%3D',null]
  ])
})

test('search accounting routes reject caller-controlled requests and redirect replay',async()=>{
  const invalid:[Manifest,Endpoint][]=[
    [firecrawl,{auth:'bearer',path:'/v2/team/credit-usage'}],
    [firecrawl,{auth:'firecrawl-report-read',path:'/v2/search'}],
    [firecrawl,{auth:'firecrawl-report-read',path:'/v2/team/credit-usage?byApiKey=true'}],
    [firecrawl,{auth:'firecrawl-report-read',path:'/v2/team/activity',firecrawlCursor:'short'}],
    [firecrawl,{auth:'firecrawl-report-read',path:'/v2/team/credit-usage',firecrawlRead:'daily'}],
    [searchapi,{auth:'searchapi-report-read',path:'/api/v1/search_history'}],
    [searchapi,{auth:'searchapi-report-read',path:'/api/v1/search_analytics',searchApiDate:'2026-02-30'}],
    [searchapi,{auth:'searchapi-report-read',path:'/api/v1/search_analytics?engine=google',searchApiDate:'2026-11-30'}],
    [searchapi,{auth:'searchapi-report-read',path:'/api/v1/me',origin:'https://not-search.example.test'}],
    [serpapi,{auth:'account-query-key',path:'/account.json'}],
    [serpapi,{auth:'serpapi-report-read',path:'/account.json',json:()=>({})}]
  ]
  const blocked:typeof fetch=async()=>assert.fail('unexpected request')
  for(const [provider,endpoint] of invalid) {
    assert.throws(()=>createProviderHttp(provider,endpoint,key,blocked),{code:'invalid_manifest'})
  }
  assert.throws(()=>createProviderHttp(searchapi,{auth:'searchapi-report-read',path:'/api/v1/me'},
    {...key,zeroRetention:'false'},blocked),{code:'invalid_credentials'})
  let attempts=0
  const redirect=createProviderHttp(serpapi,{auth:'serpapi-report-read',path:'/account.json'},key,async()=>{
    attempts++
    return new Response(null,{status:302,headers:{location:'https://other.example.test/not-an-account-report'}})
  })
  await assert.rejects(redirect.get(),{code:'upstream_error'})
  assert.equal(attempts,1)
})

test('Serpex restricts reporting to three rolling windows and preserves only reviewed throttle headers',async()=>{
  const serpex=manifest('serpex','https://api.serpex.dev')
  const calls:string[]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.body,undefined)
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+key.apiKey)
    assert.equal(url.searchParams.size,1)
    calls.push(url.href)
    return url.searchParams.get('days')==='30'
      ? new Response('private vendor body',{status:429,headers:{
          'retry-after':'15','x-ratelimit-limit':'25','x-ratelimit-remaining':'0'}})
      : Response.json({effective_days:Number(url.searchParams.get('days'))})
  }
  for(const days of [1,7,30] as const){
    const reader=createProviderHttp(serpex,{auth:'serpex-report-read',path:'/api/usage',serpexDays:days},key,fetcher)
    if(days===30){
      const before=Date.now()
      await assert.rejects(reader.get(),(error:unknown)=>{
        assert.ok(error&&typeof error==='object'&&'retryAt' in error)
        assert.ok(typeof error.retryAt==='number'&&error.retryAt>=before+15000)
        assert.equal((error as {limit?:string}).limit,'25')
        assert.equal((error as {remaining?:string}).remaining,'0')
        assert.doesNotMatch(String(error),/private vendor body/)
        return true
      })
    }else await reader.get()
  }
  assert.deepEqual(calls,[1,7,30].map(days=>'https://api.serpex.dev/api/usage?days='+days))
  for(const endpoint of [
    {auth:'serpex-report-read',path:'/api/usage'},
    {auth:'serpex-report-read',path:'/api/usage',serpexDays:31},
    {auth:'serpex-report-read',path:'/api/usage?days=1',serpexDays:1},
    {auth:'serpex-report-read',path:'/api/search',serpexDays:1},
    {auth:'bearer',path:'/api/usage?days=7'}
  ] as Endpoint[])assert.throws(()=>createProviderHttp(serpex,endpoint,key,fetcher),{code:'invalid_manifest'})
})


test('Serpex preserves a service-unavailable retry deadline without exposing its response',async()=>{
  const serpex=manifest('serpex','https://api.serpex.dev')
  const before=Date.now()
  const read=createProviderHttp(serpex,{auth:'serpex-report-read',path:'/api/usage',serpexDays:7},key,
    async()=>new Response('vendor detail must stay private',{status:503,headers:{'retry-after':'60'}}))
  await assert.rejects(read.get(),(error:unknown)=>{
    assert.ok(error&&typeof error==='object'&&'retryAt' in error)
    assert.equal((error as {code?:string}).code,'upstream_error')
    assert.equal((error as {httpStatus?:number}).httpStatus,503)
    assert.ok(typeof error.retryAt==='number'&&error.retryAt>=before+60_000)
    assert.doesNotMatch(String(error),/detail must stay private/)
    return true
  })
})
