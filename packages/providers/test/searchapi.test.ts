import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/index.ts'
import {collectSearchApiPage,searchApiHistoryFloor,searchApiLatestDate} from '../searchapi/adapter.ts'
import {searchApiAccount,searchApiAnalytics} from '../searchapi/data.ts'

const key={apiKey:'fictional-searchapi-key'},at='2026-12-01T08:30:00.000Z',day='2026-11-30'
const start=day+'T00:00:00.000Z',end=day+'T23:59:59.999Z'
const account={account:{current_month_usage:4800,monthly_allowance:10000,remaining_credits:20,remaining_searches:5220,has_automatic_early_renewal_enabled:true},
 api_usage:{searches_this_hour:1,hourly_rate_limit:200000},subscription:{period_start:'2026-11-05T00:32:04Z',period_end:'2026-12-05T00:32:04Z'}}
const stats={total_searches:5,success_count:4,error_count:1,avg_speed_time_s:1.234567,success_rate:80,error_rate:20}
const report={search_parameters:{engine:'all',bucket:'daily',time_period_min:start,time_period_max:end},
 summary:{total_searches:5,total_success:4,total_errors:1,avg_speed_time_s:1.234567,success_rate:80,error_rate:20},
 buckets:[{start_datetime:day+'T00:00:00Z',end_datetime:day+'T23:59:59Z',...stats}],
 performance_by_engine:[{engine:'google',...stats}]}
const raw=(v:unknown)=>parseLosslessJson(JSON.stringify(v))
test('SearchApi separates monthly allowance, free credit, composite remaining, current-hour limit and explicit renewal',()=>{
 const result=searchApiAccount(raw(account),at)
 assert.equal(result.points.find(p=>p[0]==='monthly_searches')?.[2]?.periodEnd,'2026-12-05T00:32:04.000Z')
 for(const id of ['remaining_credits','searches_left','hourly_limit','hourly_searches'])assert.equal(result.points.find(p=>p[0]===id)?.[2]?.periodEnd,undefined)
 assert.ok(result.points.some(p=>p[0]==='automatic_early_renewal_enabled'&&p[1]==='1'))
 const noSub=searchApiAccount(raw({...account,subscription:null,account:{remaining_credits:0,remaining_searches:0}}),at)
 assert.deepEqual(noSub.points.filter(p=>p[0]==='remaining_credits'||p[0]==='searches_left').map(p=>p[1]),['0','0'])
 assert.ok(!noSub.points.some(p=>p[0]==='automatic_early_renewal_enabled'))
 assert.throws(()=>searchApiAccount(raw({...account,error:'denied'}),at),{code:'invalid_response'})
 const partial=searchApiAccount(raw({...account,api_usage:{hourly_rate_limit:'200'}}),at)
 assert.ok(partial.points.some(p=>p[0]==='monthly_searches'));assert.ok(partial.sources.some(s=>s.id==='searchapi-hourly'&&s.status==='unavailable'))
 assert.ok(!noSub.retire.includes('automatic_early_renewal_enabled'))
 const negative=searchApiAccount(raw({...account,account:{...account.account,remaining_credits:-1,remaining_searches:5200}}),at)
 assert.equal(negative.points.find(p=>p[0]==='searches_left')?.[1],'5200')
 assert.equal(negative.points.find(p=>p[0]==='remaining_credits'),undefined)
 assert.ok(negative.sources.some(s=>s.id==='searchapi-account'&&s.status==='unavailable'))
})
test('SearchApi day matches the exact all-engine UTC window, reconcile native duplicates and keep distinct engine scopes',async()=>{
 const r=await searchApiAnalytics(raw(report),day)
 assert.equal(r.points.filter(p=>p[0]==='daily_searches').length,1)
 assert.equal(r.points.find(p=>p[0]==='daily_searches')?.[1],'5')
 assert.equal(r.points.find(p=>p[0]==='daily_engine_searches')?.[2]?.resourceId,'engine/google')
 assert.ok(r.points.every(p=>p[2]?.periodStart===start&&p[2]?.periodEnd==='2026-12-01T00:00:00.000Z'&&!p[2]?.currency))
 assert.equal(r.points.find(p=>p[0]==='daily_average_response_seconds')?.[1],'1.234567')
 const duplicate=await searchApiAnalytics(raw({...report,performance_by_engine:[...report.performance_by_engine,...report.performance_by_engine]}),day)
 assert.ok(duplicate.points.some(p=>p[0]==='daily_searches'));assert.ok(!duplicate.points.some(p=>p[0].startsWith('daily_engine_')))
 assert.equal(duplicate.sources.find(s=>s.id==='searchapi-analytics-engines')?.status,'unavailable')
 for(const broken of [{...report,error:'invalid'},{...report,next:'next-url'},{...report,search_parameters:{...report.search_parameters,engine:'google'}},
  {...report,search_parameters:{...report.search_parameters,time_period_max:day+'T23:59:59.001Z'}},{...report,buckets:[...report.buckets,...report.buckets]},
  {...report,buckets:[{...report.buckets[0],total_searches:6}]}])await assert.rejects(searchApiAnalytics(raw(broken),day),{code:'invalid_response'})
 const empty=await searchApiAnalytics(raw({...report,summary:undefined,buckets:[],performance_by_engine:[]}),day)
 assert.deepEqual(empty.points,[])
 const zero=await searchApiAnalytics(raw({...report,summary:{total_searches:0},buckets:[],performance_by_engine:[]}),day)
 assert.equal(zero.points.find(p=>p[0]==='daily_searches')?.[1],'0')
 const inconsistent=await searchApiAnalytics(raw({...report,summary:{total_searches:0},buckets:[]}),day)
 assert.ok(!inconsistent.points.some(p=>p[0]==='daily_searches'))
 assert.ok(inconsistent.sources.every(s=>s.status==='unavailable'))
 const incomplete=await searchApiAnalytics(raw({...report,performance_by_engine:[{engine:'google',total_searches:3}]}),day)
 assert.ok(incomplete.points.some(p=>p[0]==='daily_searches'&&p[1]==='5'))
 assert.equal(incomplete.sources.find(s=>s.id==='searchapi-analytics-engines')?.status,'unavailable')
})
test('SearchApi uses fixed bearer account and free Scale analytics routes, bounds dates, and isolates entitlement denial',async()=>{
 const manifest=findProvider('searchapi')!,calls:string[]=[]
 const mocked=(deny=false):typeof fetch=>async(input,init)=>{
  const url=new URL(String(input));assert.equal(url.origin,'https://www.searchapi.io');assert.equal(init?.method,'GET')
  assert.equal(init?.redirect,'manual');assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+key.apiKey)
  assert.equal(url.searchParams.get('zero_retention'),'true');calls.push(url.pathname)
  if(url.pathname==='/api/v1/me'){assert.equal(url.searchParams.size,1);return Response.json(account)}
  assert.equal(url.pathname,'/api/v1/search_analytics');assert.equal(url.searchParams.get('time_period_min'),start);assert.equal(url.searchParams.get('time_period_max'),end)
  assert.equal(url.searchParams.get('bucket'),'daily');assert.equal(url.searchParams.get('engine'),null)
  return deny?new Response(null,{status:403}):Response.json(report)
 }
 const auth={...key,zeroRetention:'true'}
 const good=await collectSearchApiPage(manifest,auth,at,mocked(),undefined,()=>at)
 assert.ok(good.observations.some(p=>p.metricId==='searchapi.daily_engine_searches'))
 assert.ok(good.observations.every(p=>p.currency===undefined&&p.kind!=='cost'))
 assert.deepEqual(calls,['/api/v1/me','/api/v1/search_analytics'])
 calls.length=0;assert.ok((await collectSearchApiPage(manifest,auth,at,mocked(),day)).observations.every(p=>p.reportedDate===day))
 assert.deepEqual(calls,['/api/v1/search_analytics'])
 const denied=await collectSearchApiPage(manifest,auth,at,mocked(true));assert.ok(denied.observations.some(p=>p.metricId==='searchapi.monthly_searches'))
 calls.length=0
 for(const d of ['2026-12-01','2026-02-30','2024-11-01'])await assert.rejects(collectSearchApiPage(manifest,auth,at,mocked(),d),{code:'invalid_timestamp'})
 assert.equal(calls.length,0);assert.equal(searchApiLatestDate(Date.parse(at)),day);assert.equal(searchApiHistoryFloor(Date.parse(at)),'2025-12-02')
})
