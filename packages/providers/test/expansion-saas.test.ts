import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory} from '../src/index.ts'

const now = '2026-11-01T06:00:00.000Z'
const key = {apiKey:'example'}
type Routes = Record<string, unknown>
function mock(origin: string, routes: Routes, authorization: string, accept?:string): typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,origin)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),authorization)
    if (accept) assert.equal(new Headers(init?.headers).get('accept'),accept)
    const route = url.pathname + url.search
    assert.ok(Object.hasOwn(routes,route),route)
    return Response.json(routes[route])
  }
}
const basic = 'Basic ' + btoa('user:example')
const bearer = 'Bearer example'

test('BrowserStack keeps the Automate caller’s capacity, queue and team allocation distinct',async()=>{
  const automate=mock('https://api.browserstack.com',{
    '/automate/plan.json':{parallel_sessions_running:2,parallel_sessions_max_allowed:10,queued_sessions:0,queued_sessions_max_allowed:50,team_parallel_sessions_max_allowed:3}
  },basic)
  const page=await collectProviderPage('browserstack',{...key,keyId:'user'},now,undefined,(input,init)=>
    String(input)==='https://api.browserstack.com/automate/plan.json'?automate(input,init):Promise.resolve(new Response(null,{status:403})))
  assert.deepEqual(page.observations.map(x=>[x.metricId,x.value]),[
    ['browserstack.running_sessions','2'],['browserstack.session_limit','10'],['browserstack.queued_sessions','0'],['browserstack.queue_limit','50'],['browserstack.team_session_limit','3']])
})
test('Sauce Labs reads organization allocations for the selected region and omits unreliable real device usage',async()=>{
  const site='api.eu-central-1.saucelabs.com'
  const page=await collectProviderPage('saucelabs',{...key,keyId:'user',site},now,undefined,mock('https://'+site,{
    '/rest/v1.2/users/user/concurrency':{concurrency:{organization:{current:{mac_vms:2,vms:3,rds:0},allowed:{mac_vms:5,vms:8,rds:7}},team:{current:{vms:1}}}}
  },basic))
  assert.deepEqual(page.observations.map(x=>x.value),['2','3','5','8','7'])
})
test('CircleCI keeps organization Insights credit estimates separate from workflow counts',async()=>{
  const metrics={total_runs:24,total_duration_secs:2345,total_credits_used:713,success_rate:1,throughput:0.8}
  const page=await collectProviderPage('circleci',{...key,vcs:'gh',organization:'example'},now,undefined,mock('https://circleci.com',{
    '/api/v2/organization/gh/example':{id:'96f36c1c-bb6f-463d-8bb7-2a9d6dd1a287',name:'Example',slug:'gh/example',vcs_type:'github'},
    '/api/v2/insights/gh/example/summary?reporting-window=last-30-days':{org_data:{metrics,trends:metrics},org_project_data:[],all_projects:[]}
  },bearer))
  for(const [key,value,quality] of [['recent_credits','713','estimated'],['recent_runs','24','actual'],['recent_duration','2345','actual']]){
    const point=page.observations.find(x=>x.metricId==='circleci.'+key)
    assert.deepEqual([point?.value,point?.quality],[value,quality])
  }
})
test('Sumo Logic keeps a fractional forecast separate from actual contract credit usage',async()=>{
  const site='api.jp.sumologic.com'
  const page=await collectProviderPage('sumologic',{...key,keyId:'user',site},now,undefined,async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://'+site)
    assert.equal(new Headers(init?.headers).get('authorization'),basic)
    if(url.pathname==='/api/v1/account/status')return Response.json({planType:'Paid',applicationUse:'ALLOWED',canUpdatePlan:false,
      pricingModel:'credits',totalCredits:899})
    if(url.pathname==='/api/v1/account/usageForecast')return Response.json({usagePercentage:1.2,averageUsage:2.75,forecastedUsage:45.57})
    return new Response(null,{status:403})
  })
  assert.deepEqual(page.observations.filter(x=>['credits','percent'].includes(x.unit)).map(x=>[x.value,x.quality]),
    [['899','actual'],['1.2','actual'],['2.75','actual'],['45.57','estimated']])
})
test('PagerDuty reports each license separately and preserves unlimited availability as absent',async()=>{
  const site='api.eu.pagerduty.com'
  const licenses=mock('https://'+site,{
    '/licenses':{licenses:[{id:'P123',current_value:13,allocations_available:17},{id:'P456',current_value:9,allocations_available:null}]}
  },'Token token=example','application/vnd.pagerduty+json;version=2')
  const page=await collectProviderPage('pagerduty',{...key,site},now,undefined,(url,init)=>
    init?.method==='POST'?Promise.resolve(new Response(null,{status:403})):licenses(url,init))
  assert.deepEqual(page.observations.map(x=>[x.value,x.resourceId]),[['13','license/P123'],['17','license/P123'],['30','license/P123'],['9','license/P456']])
  assert.equal(page.observations.at(-1)?.quotaLimitKind,'unlimited')
})
test('Segment selects the requested UTC date from cumulative workspace records across the month boundary',async()=>{
  const site='eu1.api.segmentapis.com'
  const snapshots=[{timestamp:'2026-10-30T12:00:00Z',apiCalls:'50'},{timestamp:'2026-10-31T12:00:00Z',apiCalls:'82'}]
  const mtu={timestamp:'2026-10-31T12:00:00Z',identified:'33',neverIdentified:'5',anonymous:'9',anonymousIdentified:'4',
    periodStart:Date.parse('2026-10-01T00:00:00Z')/1000,periodEnd:Date.parse('2026-11-01T00:00:00Z')/1000}
  const read:typeof fetch=async(input,init)=>{
    const u=new URL(String(input))
    assert.equal(u.origin,'https://'+site);assert.equal(new Headers(init?.headers).get('authorization'),bearer)
    if(u.pathname==='/events/volume'||u.pathname.includes('/sources/'))return new Response(null,{status:403})
    assert.equal(u.searchParams.get('period'),'2026-10-01')
    const list=u.pathname==='/usage/api-calls/daily'?{dailyWorkspaceAPICallsUsage:snapshots}:{dailyWorkspaceMTUUsage:[mtu]}
    return Response.json({data:{...list,pagination:{current:'MA==',next:null}}})
  }
  const page=await collectProviderHistory('segment',{...key,site},'2026-10-31',now,read)
  assert.deepEqual(page.observations.map(x=>[x.value,x.reportedDate]),[
    ['82','2026-10-31'],['33','2026-10-31'],['5','2026-10-31'],['9','2026-10-31'],['4','2026-10-31'],['38','2026-10-31']])
})
test('Bitly monthly limit counters stay separated by feature and daily shorten count history is date-scoped',async()=>{
  const credentials={...key}
  const dayPath='/v4/organizations/O123/shorten_counts?unit=day&units=1&unit_reference=2026-10-31T23%3A59%3A59Z'
  const routes={
    '/v4/organizations':{organizations:[{guid:'O123'}]},
    '/v4/groups?organization_guid=O123':{groups:[]},
    '/v4/user/platform_limits':{platform_limits:[]},
    '/v4/organizations/O123/plan_limits':{organization_guid:'O123',plan_limits:[{name:'api_calls',count:18,limit:1000},{name:'links',count:0,limit:10}]},
    [dayPath]:{unit:'day',units:1,metrics:[{key:'2026-10-31',value:4}]}
  }
  const page=await collectProviderPage('bitly',credentials,now,undefined,mock('https://api-ssl.bitly.com',routes,bearer))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.filter(x=>x.metricId.startsWith('bitly.plan_')).map(x=>[x.resourceId,x.value]),
    [['organization/O123/plan/api_calls','18'],['organization/O123/plan/api_calls','1000'],
      ['organization/O123/plan/links','0'],['organization/O123/plan/links','10']])
  const history=await collectProviderHistory('bitly',credentials,'2026-10-31',now,mock('https://api-ssl.bitly.com',routes,bearer))
  assert.deepEqual(history.observations.map(x=>[x.resourceId,x.value,x.reportedDate]),[['organization/O123','4','2026-10-31']])
})

test('Regional credentials are never sent to an unlisted origin',async()=>{
  let requests=0
  for (const [provider,credentials] of [
    ['pagerduty',{...key,site:'example.invalid'}],['segment',{...key,site:'api.segmentapis.com.evil.example'}],
    ['sumologic',{...key,keyId:'user',site:'api.sumologic.com@invalid.example'}],
    ['saucelabs',{...key,keyId:'user',site:'api.us-west-1.saucelabs.com/path'}]
  ] as const) {
    await assert.rejects(collectProviderPage(provider,credentials,now,undefined,async()=>{
      requests++
      return Response.json({})
    }),{code:'invalid_credentials'})
  }
  assert.equal(requests,0)
})
test('PagerDuty rejects duplicate license series',async()=>{
  const site='api.pagerduty.com'
  const payload={id:'P123',current_value:2,allocations_available:1}
  const licenses=mock('https://'+site,{'/licenses':{licenses:[payload,payload]}},'Token token=example')
  const run=collectProviderPage('pagerduty',{...key,site},now,undefined,(url,init)=>
    init?.method==='POST'?Promise.resolve(new Response(null,{status:403})):licenses(url,init))
  await assert.rejects(run,{code:'invalid_response'})
})
