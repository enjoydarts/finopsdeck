import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {sauceActivity,sauceIdentity,sauceLive,sauceUsage} from '../saucelabs/data.ts'

const org='9f3b2a17-6c4d-4e8a-b5f2-0d1e7c9a8b34',team='d13cc39b-78da-4015-aa3c-a67b234ecb0b'
const day='2026-08-15',at='2026-08-16T01:00:00Z',region='eu-central-1'
const wire=(v:unknown)=>parseLosslessJson(JSON.stringify(v))
const native={organization:org,username:'fixture-user',auth_method:'basic',sub:'usr_'+team,credential_id:'sensitive-id'}
const current={concurrency:{organization:{id:org.replaceAll('-',''),current:{mac_vms:1,vms:3,rds:987},allowed:{vms:10,rds:5,mac_vms:7}},
 team:{id:team,current:{vms:0,rds:999},allowed:{vms:3}}},timestamp:1786842000}
const kind='total_virtual_machine'
const usage={by_org:{org_id:org,data:[{time:day+'T00:00:00Z',values:[{resource_type:kind,
 concurrency:{max:4,min:0,max_org_concurrency_team_share:[{team_id:team,pct:25,avg_concurrency:0.75}]},
 limits:{total:10,resource:8,total_original:9,resource_original:7}}]}]}}
test('Sauce binds service identity and separates live organization/team readings and unreliable real-device utilization',()=>{
 assert.equal(sauceIdentity(wire(native),'fixture-user'),org)
 for(const bad of [{...native,username:'other-user'},{...native,auth_method:'oauth_token'},{...native,organization:'private-name'}])
  assert.throws(()=>sauceIdentity(wire(bad),'fixture-user'))
 const r=sauceLive(wire(current),at)
 assert.equal(r.organization,org);assert.deepEqual(r.points.slice(0,5).map(p=>p[1]),['1','3','7','10','5'])
 assert.equal(r.points.find(p=>p[0]==='team_vms_in_use')?.[2]?.resourceId,'team/'+team)
 assert.doesNotMatch(JSON.stringify(r.points),/987|999/)
 assert.throws(()=>sauceLive(wire({...current,has_more:true}),at))
})
test('Sauce daily concurrency validates org, cloud, date and extrema, and retains only named resource/team dimensions',()=>{
 const p=sauceUsage(wire(usage),org,region,'vdc',day,true)
 assert.equal(p.find(x=>x[0]==='daily_peak_concurrency')?.[1],'4')
 assert.equal(p.find(x=>x[0]==='daily_team_peak_share')?.[1],'25')
 assert.equal(p.find(x=>x[0]==='daily_team_mean_concurrency')?.[1],'0.75')
 assert.equal(p.find(x=>x[0]==='analytics_resource_limit')?.[2]?.reportedDate,undefined)
 assert.ok(sauceUsage(wire(usage),org,region,'vdc',day,false).every(x=>!x[0].startsWith('analytics_')))
 assert.deepEqual(sauceUsage(wire({by_org:{org_id:org,data:[]}}),org,region,'vdc',day,false),[])
 assert.throws(()=>sauceUsage(wire(usage),team,region,'vdc',day,true))
 assert.throws(()=>sauceUsage(wire(usage),org,region,'rdc',day,true))
 const group=usage.by_org.data[0]!
 for(const invalid of [{...group,time:'2026-08-13'},{...group,values:[...group.values,...group.values]},
  {...group,values:[{...group.values[0],concurrency:{min:5,max:2}}]}]){
  assert.throws(()=>sauceUsage(wire({by_org:{org_id:org,data:[invalid]}}),org,region,'vdc',day,true))
 }
})
test('Sauce organization activity preserves unlabelled series independently, hashes metadata, and checks native parallel arrays',async()=>{
 const row={datestamp:[day],jobs:[5],minutes:[0.125],ccy_exec_mean:[0.75],ccy_exec_peak:[2]}
 const a=await sauceActivity(wire({'private-user@example.invalid':row,other:{...row,jobs:[0]}}),region,day)
 assert.equal(a.length,8);assert.equal(new Set(a.map(x=>x[2]?.resourceId)).size,2)
 assert.ok(a.every(x=>x[2]?.coverage==='resource'&&x[2]?.reportedDate===day&&x[2]?.resourceId!=='account'))
 assert.doesNotMatch(JSON.stringify(a),/private|other/)
 await assert.rejects(sauceActivity(wire({private:{...row,jobs:[]}}),region,day))
 await assert.rejects(sauceActivity(wire({private:{...row,partial:true}}),region,day))
})

import {collectProviderPage,collectProviderHistory} from '../src/index.ts'
const credentials={site:'api.eu-central-1.saucelabs.com',keyId:'fixture.user',apiKey:'local-fixture'}
function request(calls:string[],override:(u:URL)=>Response|undefined=()=>undefined):typeof fetch{
 return async (input,init)=>{
  const u=new URL(String(input));calls.push(u.pathname+'?'+u.searchParams.get('source'))
  assert.equal(u.origin,'https://'+credentials.site);assert.equal(init?.method,'GET');assert.equal(init.redirect,'manual')
  assert.equal(new Headers(init.headers).get('authorization'),'Basic '+btoa(credentials.keyId+':'+credentials.apiKey))
  const changed=override(u);if(changed)return changed
  if(u.pathname==='/auth/v1/identity')return Response.json({...native,username:credentials.keyId})
  if(u.pathname==='/rest/v1.2/users/fixture.user/concurrency')return Response.json(current)
  if(u.pathname==='/rest/v1/activity/organization'){
   assert.deepEqual(Object.fromEntries(u.searchParams),{since:String(Date.parse(day+'T00:00:00Z')/1000),until:String(Date.parse(day+'T00:00:00Z')/1000+86400)})
   return Response.json({secretLabel:{datestamp:[day],jobs:[0],minutes:[0.125]}})
  }
  assert.equal(u.pathname,'/usage-analytics/v1/concurrency/org')
  const cloud=u.searchParams.get('source')
  assert.deepEqual(Object.fromEntries(u.searchParams),{org_id:org,source:cloud,granularity:'daily',start_date:day+'T00:00:00Z',end_date:'2026-08-16T00:00:00Z'})
  return Response.json(cloud==='vdc'?usage:{by_org:{org_id:org,data:[]}})
 }
}
test('Sauce public snapshot and history bind selected-region Basic credentials, closed dates, and report-specific refresh',async()=>{
 const calls:string[]=[],receipt='2026-08-16T01:15:00Z'
 const page=await collectProviderPage('saucelabs',credentials,at,undefined,request(calls),()=>receipt)
 assert.deepEqual(page.refreshMetricIds,[]);assert.ok(page.refreshResourceMetrics?.every(r=>!r.resourceId.endsWith('/rdc')));
 assert.equal(calls.length,5);assert.equal(page.error,undefined);assert.equal(page.sources?.length,5)
 assert.equal(page.sources?.find(s=>s.id==='saucelabs-rdc-usage')?.status,'no_data')
 const peak=page.observations.find(p=>p.metricId==='saucelabs.daily_peak_concurrency')!
 assert.deepEqual([peak.resourceId,peak.value,peak.periodStart,peak.periodEnd,peak.reportedDate],
  ['region/'+region+'/organization/'+org+'/vdc/'+kind,'4',day+'T00:00:00.000Z','2026-08-16T00:00:00.000Z',day])
 assert.ok(page.observations.every(p=>p.observedAt==='2026-08-16T01:15:00.000Z'&&!p.currency))
 assert.doesNotMatch(JSON.stringify(page),/fixture\.user|sensitive-id|secretLabel/)
 const histCalls:string[]=[]
 const history=await collectProviderHistory('saucelabs',credentials,day,at,request(histCalls))
 assert.equal(histCalls.length,4);assert.equal(history.refreshResourceMetrics,undefined)
 assert.ok(history.observations.length>0&&history.observations.every(p=>p.metricId.startsWith('saucelabs.daily_')&&p.reportedDate===day))
 await assert.rejects(collectProviderHistory('saucelabs',credentials,'2026-08-16',at,request(histCalls)),{code:'invalid_timestamp'})
 assert.equal(histCalls.length,4)
})
test('Sauce permission denial, cross-org replies and partial reports retain only independently confirmed sources',async()=>{
 const cases=[
  {source:'saucelabs-vdc-usage',match:(u:URL)=>u.searchParams.get('source')==='vdc',response:()=>new Response(null,{status:403})},
  {source:'saucelabs-vdc-usage',match:(u:URL)=>u.searchParams.get('source')==='vdc',response:()=>Response.json({by_org:{org_id:team,data:[]}})},
  {source:'saucelabs-live-concurrency',match:(u:URL)=>u.pathname.endsWith('/concurrency'),response:()=>Response.json({concurrency:{organization:{...current.concurrency.organization,id:team}}})},
  {source:'saucelabs-org-activity',match:(u:URL)=>u.pathname.includes('/activity/'),response:()=>Response.json({partial:true})}
 ]
 for(const c of cases){
  const page=await collectProviderPage('saucelabs',credentials,at,undefined,request([],u=>c.match(u)?c.response():undefined))
  assert.equal(page.sources?.find(s=>s.id===c.source)?.status,'unavailable')
  assert.ok(page.observations.length>0)
  if(c.source==='saucelabs-vdc-usage')assert.ok(page.refreshResourceMetrics?.every(r=>!r.resourceId.endsWith('/vdc')))
  if(c.source==='saucelabs-live-concurrency')assert.ok(page.observations.every(p=>p.resourceId!=='account'))
 }
})
test('Sauce binds fallback discovery only to a native live organization and keeps absent data silent',async()=>{
 const denied=(u:URL)=>u.pathname==='/auth/v1/identity'?new Response(null,{status:403}):undefined
 const currentPage=await collectProviderPage('saucelabs',credentials,at,undefined,request([],denied))
 assert.equal(currentPage.sources?.find(s=>s.id==='saucelabs-identity')?.status,'unavailable')
 assert.equal(currentPage.sources?.find(s=>s.id==='saucelabs-vdc-usage')?.status,'available')
 const historyCalls:string[]=[],history=await collectProviderHistory('saucelabs',credentials,day,at,request(historyCalls,denied))
 assert.equal(historyCalls.length,2)
 assert.ok(history.observations.every(p=>p.metricId.startsWith('saucelabs.daily_activity_')))
 const next={...usage.by_org.data[0],time:'2026-08-16T00:00:00Z'}
 assert.equal(sauceUsage(wire({by_org:{org_id:org,data:[next]}}),org,region,'vdc',day,true).length,0)
 const fractionalBoundary={...next,time:'2026-08-16T00:00:00.0000001Z'}
 assert.throws(()=>sauceUsage(wire({by_org:{org_id:org,data:[fractionalBoundary]}}),org,region,'vdc',day,true))
 const failed=await collectProviderPage('saucelabs',credentials,at,undefined,request([],u=>u.pathname.includes('/activity/')?
  new Response(null,{status:429,headers:{'Retry-After':'60'}}):undefined))
 assert.equal(failed.error,'rate_limited');assert.ok(failed.retryAt)
})
