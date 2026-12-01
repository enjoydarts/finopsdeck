import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp,type Endpoint,type Manifest} from '../src/index.ts'

function manifest(id:string,origins:readonly string[]):Manifest {
  return {id,name:id,version:'1.0.0',sdkVersion:'1',category:'developer_tools',docsUrl:origins[0]!,
    verification:'fixture_tested',synthetic:false,capabilities:['usage'],allowedOrigins:origins,connections:[],jobs:[],metrics:[],
    fields:[{id:'apiKey',labelKey:'apiKey',kind:'secret',required:true},
      ...(['browserstack','saucelabs'].includes(id)?[{id:'keyId',labelKey:'keyId',kind:'text' as const,required:true}]:[]),
      ...(id==='browserstack'?[]:[{id:'site',labelKey:'site',kind:'text' as const,required:true}])]}
}
const browser=manifest('browserstack',['https://api.browserstack.com','https://api-cloud.browserstack.com'])
const sauce=manifest('saucelabs',['https://api.eu-central-1.saucelabs.com'])
const pager=manifest('pagerduty',['https://api.eu.pagerduty.com','https://api.pagerduty.com'])
const key={apiKey:'fixture-key',keyId:'Fixture_User'}
const sauceKey={...key,site:'api.eu-central-1.saucelabs.com'}
const pagerKey={apiKey:key.apiKey,site:'api.eu.pagerduty.com'}
const org='00000000-0000-4000-8000-000000000001'
const date='2026-12-31'
const browserAuth='browserstack-report-read'
const sauceAuth='saucelabs-report-read'
const pagerAuth='pagerduty-report-read'

test('operations reads pin origin, authentication, report method, and UTC day',async()=>{
  const requests:[string,string|undefined,string|null,unknown][]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    const headers=new Headers(init?.headers)
    requests.push([String(input),init?.method,headers.get('authorization'),init?.body&&JSON.parse(String(init.body))])
    return Response.json({})
  }
  const endpoints:[Manifest,Endpoint,Record<string,string>][]=[
    [browser,{auth:browserAuth,path:'/user/v2/team-detail',browserStackPage:4},key],
    [browser,{auth:browserAuth,path:'/app-automate/plan.json'},key],
    [sauce,{auth:sauceAuth,path:'/rest/v1.2/users/{keyId}/concurrency'},sauceKey],
    [sauce,{auth:sauceAuth,path:'/usage-analytics/v1/concurrency/org',sauceDate:date,sauceOrganization:org,sauceSource:'rdc'},sauceKey],
    [pager,{auth:pagerAuth,path:'/analytics/metrics/incidents/all',pagerdutyDate:date},pagerKey],
    [pager,{auth:'pagerduty-oauth-read',path:'/licenses'},pagerKey]
  ]
  for(const [provider,endpoint,credentials] of endpoints){
    const client=createProviderHttp(provider,endpoint,credentials,fetcher)
    await assert.rejects(client.get('wrong'),{code:'unsupported_cursor'})
    await client.get()
    await assert.rejects(client.get(),{code:'unsupported_cursor'})
  }
  const basic='Basic '+btoa('Fixture_User:fixture-key')
  assert.deepEqual(requests,[
    ['https://api.browserstack.com/user/v2/team-detail?page=4','GET',basic,undefined],
    ['https://api-cloud.browserstack.com/app-automate/plan.json','GET',basic,undefined],
    ['https://api.eu-central-1.saucelabs.com/rest/v1.2/users/Fixture_User/concurrency','GET',basic,undefined],
    ['https://api.eu-central-1.saucelabs.com/usage-analytics/v1/concurrency/org?org_id='+org+'&source=rdc&granularity=daily&start_date=2026-12-31T00%3A00%3A00Z&end_date=2027-01-01T00%3A00%3A00Z','GET',basic,undefined],
    ['https://api.eu.pagerduty.com/analytics/metrics/incidents/all','POST','Token token=fixture-key',
      {filters:{created_at_start:'2026-12-31T00:00:00Z',created_at_end:'2027-01-01T00:00:00Z'},time_zone:'Etc/UTC',aggregate_unit:'day'}],
    ['https://api.eu.pagerduty.com/licenses','GET','Bearer fixture-key',undefined]
  ])
})

test('operations credentials cannot change report methods, scopes, targets or query parameters',()=>{
  const endpoints:[Manifest,Endpoint,Record<string,string>][]=[
    [browser,{auth:'basic',path:'/automate/plan.json'},key],
    [browser,{auth:browserAuth,path:'/automate/plan.json',json:()=>({})},key],
    [browser,{auth:browserAuth,path:'/user/v2/team-detail',browserStackPage:5},key],
    [browser,{auth:browserAuth,path:'/reports/usage/v1/team'},key],
    [sauce,{auth:sauceAuth,path:'/auth/v1/identity?organization=other'},sauceKey],
    [sauce,{auth:sauceAuth,path:'/usage-analytics/v1/concurrency/org',sauceOrganization:'other',sauceSource:'rdc',sauceDate:date},sauceKey],
    [sauce,{auth:sauceAuth,path:'/usage-analytics/v1/concurrency/org',sauceOrganization:org,sauceSource:'rdc',sauceDate:'2026-02-29'},sauceKey],
    [pager,{auth:'pagerduty-oauth-read',path:'/analytics/metrics/incidents/all',pagerdutyDate:date},pagerKey],
    [pager,{auth:pagerAuth,path:'/licenses',origin:'https://api.pagerduty.com'},pagerKey],
    [pager,{auth:pagerAuth,path:'/licenses',convertapiDate:date},pagerKey]
  ]
  for(const [provider,endpoint,credentials] of endpoints)assert.throws(
    ()=>createProviderHttp(provider,endpoint,credentials,async()=>assert.fail('unreviewed request')),{code:'invalid_manifest'})
})
