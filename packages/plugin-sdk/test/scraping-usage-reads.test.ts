import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp,type Endpoint,type Manifest} from '../src/index.ts'

function manifest(id:string,origins:string[]):Manifest{
  return {id,name:id,version:'1.0.0',sdkVersion:'1',category:'developer_tools',docsUrl:origins[0]!,
    verification:'fixture_tested',synthetic:false,capabilities:['usage'],allowedOrigins:origins,connections:[],
    jobs:[{id:'snapshot',intervalSeconds:3600,minIntervalSeconds:300,maxRequests:10,capabilities:['usage']}],metrics:[],
    fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true}]}
}
const scraper=manifest('scraperapi',['https://api.scraperapi.com','https://aiparser.scraperapi.com','https://datapipeline.scraperapi.com'])
const ant=manifest('scrapingant',['https://api.scrapingant.com'])
const bee=manifest('scrapingbee',['https://app.scrapingbee.com'])
const credentials={apiKey:'synthetic+/='}

test('scraping providers only forward credentials to their fixed native account read endpoints',async()=>{
  const actual:[string,string|null][]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.cache,'no-store')
    actual.push([String(input),new Headers(init?.headers).get('authorization')])
    return Response.json({})
  }
  const vectors:[Manifest,Endpoint][]=[
    [scraper,{auth:'scraperapi-report-read',path:'/account'}],
    [scraper,{auth:'scraperapi-report-read',path:'/parsers'}],
    [scraper,{auth:'scraperapi-report-read',path:'/api/projects'}],
    [scraper,{auth:'scraperapi-report-read',path:'/api/projects/{id}/jobs',scraperApiProject:'9007199254740991'}],
    [ant,{auth:'scrapingant-report-read',path:'/v2/usage'}],
    [bee,{auth:'scrapingbee-report-read',path:'/api/v1/usage'}]
  ]
  for(const [provider,endpoint] of vectors){
    const reader=createProviderHttp(provider,endpoint,credentials,fetcher)
    await assert.rejects(reader.get('untrusted'),{code:'unsupported_cursor'})
    await reader.get()
    await assert.rejects(reader.get(),{code:'unsupported_cursor'})
  }
  assert.deepEqual(actual,[
    ['https://api.scraperapi.com/account?api_key=synthetic%2B%2F%3D',null],
    ['https://aiparser.scraperapi.com/parsers?api_key=synthetic%2B%2F%3D',null],
    ['https://datapipeline.scraperapi.com/api/projects?api_key=synthetic%2B%2F%3D',null],
    ['https://datapipeline.scraperapi.com/api/projects/9007199254740991/jobs?api_key=synthetic%2B%2F%3D',null],
    ['https://api.scrapingant.com/v2/usage?x-api-key=synthetic%2B%2F%3D',null],
    ['https://app.scrapingbee.com/api/v1/usage','Bearer synthetic+/=']
  ])
})

test('scraping provider credentials cannot select targets, mutate data or forward credentials through a redirect',async()=>{
  const invalid:[Manifest,Endpoint][]=[
    [scraper,{auth:'scraperapi-report-read',path:'/account/keys'}],
    [scraper,{auth:'scraperapi-report-read',path:'/api/projects/{id}/jobs',scraperApiProject:'9007199254740992'}],
    [scraper,{auth:'scraperapi-report-read',path:'/api/projects/{id}/jobs',scraperApiProject:'3/../4'}],
    [scraper,{auth:'scraperapi-report-read',path:'/api/projects/{id}/jobs',scraperApiProject:'03'}],
    [scraper,{auth:'scraperapi-report-read',path:'/api/projects',origin:'https://api.scraperapi.com'}],
    [scraper,{auth:'scraperapi-report-read',path:'/api/projects',json:()=>({})}],
    [ant,{auth:'account-query-key',path:'/v2/usage'}],
    [ant,{auth:'scrapingant-report-read',path:'/v2/usage?limit=5'}],
    [bee,{auth:'scrapingbee-report-read',path:'/api/v1'}]
  ]
  for(const [provider,endpoint] of invalid)assert.throws(
    ()=>createProviderHttp(provider,endpoint,credentials,async()=>assert.fail('unaudited call')),{code:'invalid_manifest'})
  let requests=0
  const reader=createProviderHttp(scraper,{auth:'scraperapi-report-read',path:'/account'},credentials,async()=>{
    requests++
    return new Response(null,{status:302,headers:{location:'https://other.example.invalid'}})
  })
  await assert.rejects(reader.get(),{code:'upstream_error'})
  assert.equal(requests,1)
})
