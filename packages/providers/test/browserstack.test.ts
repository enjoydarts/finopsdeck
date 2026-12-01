import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage} from '../src/index.ts'

const at='2026-12-01T12:00:00.000Z',credentials={keyId:'fixture-user',apiKey:'fixture-access'}
const plan={automate_plan:'Automate',parallel_sessions_running:2,parallel_sessions_max_allowed:10,queued_sessions:0,queued_sessions_max_allowed:5,team_parallel_sessions_max_allowed:3}
const generated='2026-12-01T11:59:59Z'
const queue={meta:{generatedAt:generated,persona:'org access',summary:{totalParallelsUsed:2,maximumParallelsAllowed:10,totalQueuedSessions:0,maximumQueueAllowed:5}},
 usageByTeam:[{teamId:701,teamName:'private-team',maximumTeamParallelsAllowed:3,members:[{userId:29,userName:'private-person',parallelsUsed:2,sessionQueued:0}]}]}
function orgTeam(name:string){return {name,created_at:'2026-05-01T00:00:00Z',licenses_allocated:{app_live:{val:10,type:'Team'},live:{val:'Unlimited',type:'Org'}},screenshots_allocated:{percy:{val:'NA',type:'Org'}},parallels_allocated:{automate:{val:0,type:'Org'}},user_count:2,user_details:[{email:'private-person@example.invalid'}]}}
function teams(rows:unknown[],page=1,total=rows.length,size=15){return {count:rows.length,team_details:rows,pagination:{current_page:page,per_page:size,total_pages:Math.max(1,Math.ceil(total/size)),total_count:total}}}
const paths={automate:'/automate/plan.json',app:'/app-automate/plan.json',pool:'/app-automate/current_parallel_queue_usage',js:'/5/status',teams:'/user/v2/team-detail'}
function fixture(overrides:Record<string,unknown>={},calls:string[]=[]):typeof fetch{
 const defaultData:Record<string,unknown>={[paths.automate]:plan,[paths.app]:{...plan,automate_plan:'App Automate',terminal_access:'Public',parallel_sessions_running:4},[paths.pool]:queue,[paths.js]:{used_time:2.75,total_available_time:60,running_sessions:0,sessions_limit:1},
 [paths.teams+'?page=1']:teams([orgTeam('private-team'),orgTeam('private-team-2')])}
 return async(input,init)=>{
  const u=new URL(String(input)),k=u.pathname+u.search;calls.push(k)
  assert.equal(u.origin,u.pathname.startsWith('/app-')?'https://api-cloud.browserstack.com':'https://api.browserstack.com')
  assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual');assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('fixture-user:fixture-access'))
  const value=overrides[k]??defaultData[k];assert.ok(value,k);return value instanceof Response?value:Response.json(value)
 }
}
const collect=(data:Record<string,unknown>={},calls?:string[])=>collectProviderPage('browserstack',credentials,at,undefined,fixture(data,calls))
test('BrowserStack separates both plan pools, generated queue detail, fractional seconds and shared enterprise allocations',async()=>{
 const calls:string[]=[],p=await collect({},calls),points=(id:string)=>p.observations.filter(o=>o.metricId==='browserstack.'+id)
 assert.equal(calls.length,5);assert.equal(p.error,undefined)
 assert.deepEqual(points('running_sessions').map(o=>o.value),['2']);assert.equal(points('app_running_sessions')[0]?.value,'4')
 assert.equal(points('team_session_limit')[0]?.value,'3');assert.equal(points('js_used_seconds')[0]?.value,'2.75')
 assert.equal(points('pool_running_sessions')[0]?.providerUpdatedAt,'2026-12-01T11:59:59.000Z')
 assert.equal(points('allocated_licenses').length,2);assert.equal(points('allocation_unlimited').filter(o=>o.value==='1').length,1)
 assert.ok(!JSON.stringify(p).includes('private-'));assert.ok(!p.observations.some(o=>o.kind==='cost'||o.periodStart||o.periodEnd))
})
test('BrowserStack retains independent JS and app reports when another product or Enterprise attribution is denied',async()=>{
 const p=await collect({[paths.automate]:new Response(null,{status:403}),[paths.teams+'?page=1']:new Response(null,{status:403}),[paths.js]:{used_time:0,total_available_time:'Unlimited Testing Time',running_sessions:0,sessions_limit:2}})
 assert.equal(p.error,undefined);assert.ok(!p.observations.some(o=>o.metricId==='browserstack.js_time_limit_seconds'));assert.equal(p.observations.find(o=>o.metricId==='browserstack.js_time_unlimited')?.value,'1')
 assert.ok(p.sources?.some(s=>s.id==='browserstack-automate-plan'&&s.status==='unavailable'))
 assert.ok(!p.refreshMetricIds?.includes('browserstack.allocated_licenses'))
})
test('BrowserStack rejects false success, future pool generation and anomalous counts without clearing prior data',async()=>{
 const p=await collect({[paths.pool]:{...queue,meta:{...queue.meta,generatedAt:'2099-01-01T00:00:00Z'}},[paths.automate]:{...plan,success:false},[paths.js]:{used_time:-0.1,total_available_time:2,running_sessions:1,sessions_limit:2}})
 assert.equal(p.error,'invalid_response')
 for(const key of ['running_sessions','pool_running_sessions','js_used_seconds']){assert.ok(!p.observations.some(o=>o.metricId==='browserstack.'+key));assert.ok(!p.refreshMetricIds?.includes('browserstack.'+key))}
 assert.ok(p.observations.some(o=>o.metricId==='browserstack.app_running_sessions'))
})
test('BrowserStack verifies every team page and deduplicates shared org limits without summing or exposing member identities',async()=>{
 const first=Array.from({length:15},(_,n)=>orgTeam('team-'+n)),overrides={[paths.teams+'?page=1']:teams(first,1,16),[paths.teams+'?page=2']:teams([orgTeam('last')],2,16)},p=await collect(overrides)
 assert.equal(p.error,undefined);assert.equal(p.observations.filter(o=>o.metricId==='browserstack.allocated_licenses').length,16)
 for(const last of [teams([orgTeam('team-0')],2,16),{...teams([orgTeam('last')],2,16),next_cursor:'more'},teams([orgTeam('last')],2,17)]){
  const bad=await collect({...overrides,[paths.teams+'?page=2']:last});assert.equal(bad.error,'invalid_response');assert.ok(!bad.observations.some(o=>o.metricId==='browserstack.allocated_licenses'));assert.ok(!bad.refreshMetricIds?.includes('browserstack.allocated_licenses'))
 }
})
test('BrowserStack preserves explicitly private or public App Automate device access and omits unknown modes',async()=>{
 for(const [native,expected] of [['Public','0'],['Private','1'],['unknown-mode',undefined]]){
  const p=await collect({[paths.app]:{...plan,terminal_access:native}})
  assert.equal(p.observations.find(o=>o.metricId==='browserstack.app_private_device_access')?.value,expected)
  assert.ok(p.observations.some(o=>o.metricId==='browserstack.app_session_limit'))
 }
})
test('BrowserStack withholds allocations on page cap or contradictory shared values, and clears explicitly empty team inventory',async()=>{
 const many=Array.from({length:15},(_,i)=>orgTeam('team-'+i))
 const capped=await collect({[paths.teams+'?page=1']:teams(many,1,65)})
 assert.equal(capped.error,'response_too_large');assert.ok(!capped.refreshMetricIds?.includes('browserstack.visible_teams'))
 const changed={...orgTeam('team-2'),licenses_allocated:{live:{val:5,type:'Org'}}}
 const mismatch=await collect({[paths.teams+'?page=1']:teams([orgTeam('team-1'),changed])})
 assert.equal(mismatch.error,'invalid_response')
 const empty=await collect({[paths.teams+'?page=1']:teams([])})
 assert.equal(empty.observations.find(o=>o.metricId==='browserstack.visible_teams')?.value,'0')
 assert.ok(empty.refreshMetricIds?.includes('browserstack.allocated_licenses'))
})
test('BrowserStack shared-pool reports keep native group totals independent of the visible member sample',async()=>{
 const payload={meta:{...queue.meta,persona:'admin',summary:{...queue.meta.summary,totalParallelsUsed:'12',maximumParallelsAllowed:'20'}},
 usageByUserId:[{userId:'29',userName:'private-person',parallelsUsed:2,sessionQueued:0}]}
 const p=await collect({[paths.pool]:payload})
 assert.equal(p.error,undefined);assert.equal(p.observations.find(o=>o.metricId==='browserstack.pool_running_sessions')?.value,'12')
 assert.ok(!p.observations.some(o=>o.metricId==='browserstack.team_running_sessions'));assert.ok(!JSON.stringify(p).includes('private-person'))
 const old=await collect({[paths.pool]:{...payload,meta:{...payload.meta,generatedAt:'2025-12-01T12:00:00Z'}}})
 assert.equal(old.error,'invalid_response');assert.ok(!old.refreshMetricIds?.includes('browserstack.pool_running_sessions'))
})
test('BrowserStack rejects repeated member identifiers and explicit incomplete allocations, preserving unrelated products',async()=>{
 const team=queue.usageByTeam[0]!,repeated={...queue,usageByTeam:[{...team,members:[...team.members,...team.members]}]}
 const bad=await collect({[paths.pool]:repeated,[paths.teams+'?page=1']:teams([{...orgTeam('private-team'),licenses_allocated:{has_more:true}}])})
 assert.equal(bad.error,'invalid_response');assert.ok(!bad.refreshMetricIds?.includes('browserstack.allocated_licenses'));assert.ok(!bad.refreshMetricIds?.includes('browserstack.pool_running_sessions'));assert.ok(bad.observations.some(o=>o.metricId==='browserstack.running_sessions'))
})
