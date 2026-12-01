import test from 'node:test'
import assert from 'node:assert/strict'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {balance,closedPeriods,firecrawlHistoryFloor,Activity,queue} from '../firecrawl/data.ts'
const at='2026-12-01T12:00:00.000Z',wire=(v:unknown)=>parseLosslessJson(JSON.stringify(v))
const oct={startDate:'2026-10-01T00:00:00Z',endDate:'2026-10-31T23:59:59Z'}
test('Firecrawl groups exact closed UTC bins, excluding open and partially retained periods',()=>{
 const run=(p:unknown[],source:'monthly'|'daily'|'endpoints'|'monthly_tokens'='monthly',bin?:string)=>closedPeriods(wire({success:true,periods:p,...(bin?{bin}:{})}),source,at)
 assert.equal(firecrawlHistoryFloor(Date.parse(at)),'2026-09-03')
 const row=run([{...oct,totalCredits:1,creditsUsed:1},{startDate:'2026-11-01T00:00:00Z',endDate:null,creditsUsed:9},{startDate:'2026-09-01T00:00:00Z',endDate:'2026-10-01T00:00:00Z',creditsUsed:1}])
 assert.equal(row.length,1);assert.equal(row[0]?.[2]?.periodEnd,'2026-10-31T23:59:59.000Z')
 assert.throws(()=>run([{...oct,creditsUsed:1,totalCredits:2}]))
 assert.throws(()=>run([{...oct,creditsUsed:1,apiKey:'private'}]))
 assert.throws(()=>run([{...oct,endDate:'2026-10-31T11:59:59Z',creditsUsed:2}]))
 assert.throws(()=>run([{...oct,endDate:'2026-11-01T00:00:00.000001Z',creditsUsed:2}]))
 assert.throws(()=>run([{...oct,creditsUsed:1},{...oct,creditsUsed:2}]))
 assert.throws(()=>run([],'daily'))
 assert.deepEqual(run([],'daily','day'),[])
})
test('Firecrawl separates signed funding balances, queue activity and reported credit-equivalent tokens',()=>{
 assert.equal(balance(wire({success:true,data:{remainingCredits:-2,planCredits:4,billingPeriodStart:null,billingPeriodEnd:null}}),'credits',at)[0]?.[1],'-2')
 assert.equal(balance(wire({success:true,data:{remainingTokens:-30,planTokens:60}}),'tokens',at)[0]?.[1],'-30')
 assert.throws(()=>balance(wire({success:true,data:{remainingCredits:1,planCredits:4},has_more:true}),'credits',at))
 assert.throws(()=>queue(wire({success:true,jobsInQueue:0,activeJobsInQueue:2,waitingJobsInQueue:1,maxConcurrency:5}),at))
})

import {collectFirecrawlPage} from '../firecrawl/adapter.ts'
import {findProvider} from '../src/catalog.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
const manifest=findProvider('firecrawl')!,credentials={apiKey:'fixture-only'}
const day={startDate:'2026-11-30T00:00:00Z',endDate:'2026-12-01T00:00:00Z'},previous={startDate:'2026-11-29T00:00:00Z',endDate:day.startDate}
const month={startDate:'2026-11-01T00:00:00Z',endDate:'2026-11-30T23:59:59Z'}
const base='/v2/team/',credit=base+'credit-usage',token=base+'token-usage',activity=base+'activity?limit=100'
const monthly=credit+'/historical',daily=monthly+'?bin=day',endpoints=daily+'&byEndpoint=true'
const fixtures:Record<string,unknown>={
 [credit]:{success:true,data:{remainingCredits:-2,planCredits:100}},[token]:{success:true,data:{remainingTokens:-30,planTokens:1500}},
 '/v2/concurrency-check':{success:true,concurrency:2,maxConcurrency:5},
 [base+'queue-status']:{success:true,jobsInQueue:3,activeJobsInQueue:2,waitingJobsInQueue:1,maxConcurrency:5,mostRecentSuccess:'2026-12-01T11:59:58Z'},
 [monthly]:{success:true,periods:[{...month,creditsUsed:15},{...oct,totalCredits:50}]},
 [token+'/historical']:{success:true,periods:[{...month,tokensUsed:225}]},
 [daily]:{success:true,bin:'day',periods:[{...day,creditsUsed:0},{...previous,creditsUsed:7}]},
 [endpoints]:{success:true,bin:'day',periods:[{...day,creditsUsed:3,endpoint:'search'}]},
 [activity]:{success:true,data:[{id:'10000000-0000-4000-8000-000000000004',created_at:'2026-12-01 11:59:30.005',target:'private-target',endpoint:'scrape',api_version:'v2'}],cursor:null,has_more:false}
}
function fixture(calls:string[],override:Record<string,unknown>={}):typeof fetch{return async(input,init)=>{
 const u=new URL(String(input)),path=u.pathname+u.search
 calls.push(path);assert.equal(u.origin,'https://api.firecrawl.dev');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
 assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-only');assert.equal(init?.body,undefined)
 const raw=override[path]??fixtures[path];assert.notEqual(raw,undefined,path)
 return raw instanceof Response?raw.clone():Response.json(raw)
}}
test('Firecrawl snapshots keep current, prior calendar bins, grants, search and recent activity separate',async()=>{
 const calls:string[]=[],page=await collectFirecrawlPage(manifest,credentials,at,fixture(calls))
 assert.equal(page.error,undefined);assert.equal(calls.length,9)
 const value=(id:string)=>page.observations.find(p=>p.metricId==='firecrawl.'+id)
 assert.equal(value('remaining_credits')?.value,'-2');assert.equal(value('remaining_tokens')?.value,'-30');assert.equal(value('seconds_since_queue_success')?.value,'2')
 assert.equal(value('period_usage')?.periodEnd,'2026-11-30T23:59:59.000Z');assert.equal(value('period_usage')?.reportedDate,undefined)
 assert.equal(value('period_token_equivalent')?.reportedDate,'2026-11-30');assert.equal(value('daily_credits')?.value,'0')
 assert.equal(value('daily_endpoint_credits')?.value,'3');assert.equal(value('daily_endpoint_credits')?.resourceId,'endpoint/search')
 assert.equal(value('recent_activity_jobs')?.value,'1');assert.equal(value('recent_endpoint_jobs')?.resourceId,'endpoint/scrape')
 assert.equal(page.historicalObservations?.length,2)
 assert.ok(!JSON.stringify(page).includes('private-target'));assert.ok(!JSON.stringify(page).includes('10000000-0000-4000'))
 assert.deepEqual(await mapCostRecords('firecrawl','fixture',[...page.observations,...page.historicalObservations!]),[])
})
test('Firecrawl manual day selects the requested team buckets and only reads months on month end',async()=>{
 const calls:string[]=[],history=await collectFirecrawlPage(manifest,credentials,at,fixture(calls),'2026-11-29')
 assert.deepEqual(calls.sort(),[daily,endpoints].sort());assert.deepEqual(history.observations.map(v=>[v.metricId,v.value,v.reportedDate]),[['firecrawl.daily_credits','7','2026-11-29']])
 const monthCalls:string[]=[],closed=await collectFirecrawlPage(manifest,credentials,at,fixture(monthCalls),'2026-11-30')
 assert.equal(monthCalls.length,4);assert.equal(closed.observations.length,4);assert.ok(!closed.observations.some(p=>p.metricId==='firecrawl.remaining_credits'))
 for(const date of ['2026-09-02','2026-12-01','2026-11-31'])await assert.rejects(collectFirecrawlPage(manifest,credentials,at,fixture([]),date),{code:'invalid_timestamp'})
})
test('Firecrawl marks ambiguous native zero, malformed or denied sources and leaves absent usage unknown',async()=>{
 const page=await collectFirecrawlPage(manifest,credentials,at,fixture([],{
  [credit]:{success:true,data:{remainingCredits:0,billingPeriodEnd:null}},[daily]:{success:true,bin:'day',periods:[]},
  [token]:new Response(null,{status:403}),[activity]:{success:true,data:[],has_more:true,cursor:'private'},
  [endpoints]:{success:true,bin:'day',periods:[{...day,endpoint:'scrape',creditsUsed:2}],truncated:true}
 }))
 assert.equal(page.observations.find(p=>p.metricId==='firecrawl.remaining_credits')?.completeness,'unknown')
 assert.equal(page.observations.find(p=>p.metricId==='firecrawl.plan_credits'),undefined)
 assert.equal(page.sources?.find(s=>s.id==='firecrawl-daily-credits')?.status,'no_data')
 assert.equal(page.sources?.find(s=>s.id==='firecrawl-tokens')?.error,'unauthorized')
 assert.equal(page.sources?.find(s=>s.id==='firecrawl-activity')?.error,'invalid_response')
 assert.ok(!page.observations.some(p=>p.metricId.startsWith('firecrawl.recent_')||p.metricId.startsWith('firecrawl.daily_')))
 assert.ok(!page.refreshMetricIds?.includes('firecrawl.recent_endpoint_jobs'))
})
function activityPage(index:number,more:boolean){
 const items=Array.from({length:100},(_,j)=>({id:'00000000-0000-4000-8000-'+(9999-index*100-j).toString(16).padStart(12,'0'),
  created_at:'2026-12-01 10:00:00.123',api_version:'v2',endpoint:'scrape',target:null}))
 const last=items.at(-1)!,cursor=Buffer.from(last.created_at+':'+last.id).toString('base64url')
 return {success:true,data:items,has_more:more,cursor:more?cursor:null}
}
test('Firecrawl verifies every Activity cursor, ordering and terminal page before publishing an inventory count',async()=>{
 const pages=Array.from({length:4},(_,i)=>activityPage(i,true)),paths=[activity,...pages.slice(0,3).map(p=>activity+'&cursor='+p.cursor)]
 const map=Object.fromEntries(paths.map((path,i)=>[path,pages[i]])),calls:string[]=[]
 const partial=await collectFirecrawlPage(manifest,credentials,at,fixture(calls,map))
 assert.equal(calls.length,12);assert.equal(partial.sources?.find(s=>s.id==='firecrawl-activity')?.error,'response_too_large')
 assert.ok(!partial.observations.some(p=>p.metricId==='firecrawl.recent_activity_jobs'))
 const full=await collectFirecrawlPage(manifest,credentials,at,fixture([],{...map,[paths[3]!]:activityPage(3,false)}))
 assert.equal(full.observations.find(p=>p.metricId==='firecrawl.recent_activity_jobs')?.value,'400')
 const duplicate=new Activity();duplicate.append(wire(pages[0]),at,at);assert.throws(()=>duplicate.append(wire(pages[0]),at,at))
 const first=pages[0]!,last=first.data[0]!
 assert.throws(()=>new Activity().append(wire({...first,cursor:Buffer.from('foreign').toString('base64url')}),at,at))
 assert.throws(()=>new Activity().append(wire({success:true,data:[{...last,created_at:'2021-01-01T00:00:00Z'}],cursor:null,has_more:false}),at,at))
 const tied=new Activity()
 tied.append(wire({success:true,data:[{...last,id:'00000000-0000-4000-ffff-000000000000'},{...last,id:'ffffffff-ffff-4000-8000-000000000000'}],cursor:null,has_more:false}),at,at)
 assert.equal(tied.finish()[0]?.[1],'2')
})

test('Firecrawl reads one primary report before attempting other sources with a rejected bearer',async()=>{
 for(const [date,path] of [[undefined,credit],['2026-11-29',daily],['2026-11-30',monthly]] as const){
  const calls:string[]=[]
  await assert.rejects(collectFirecrawlPage(manifest,credentials,at,fixture(calls,{[path]:new Response(null,{status:401})}),date),{code:'unauthorized',httpStatus:401})
  assert.deepEqual(calls,[path])
 }
 const calls:string[]=[],partial=await collectFirecrawlPage(manifest,credentials,at,fixture(calls,{[credit]:new Response(null,{status:403})}))
 assert.equal(calls.length,9);assert.equal(partial.sources?.find(s=>s.id==='firecrawl-credits')?.error,'unauthorized')
 assert.ok(partial.observations.some(o=>o.metricId==='firecrawl.concurrent_jobs'))
})

test('Firecrawl preserves exact fractional credit-equivalent tokens across the three native token metrics',async()=>{
 const page=await collectFirecrawlPage(manifest,credentials,at,fixture([],{
  [token]:{success:true,data:{remainingTokens:-1.5,planTokens:150.75}},
  [token+'/historical']:{success:true,periods:[{...month,tokensUsed:15.375}]}
 }))
 assert.equal(page.error,undefined)
 assert.deepEqual(page.observations.filter(p=>p.unit==='tokens').map(p=>[p.metricId,p.value]),[
  ['firecrawl.remaining_tokens','-1.5'],['firecrawl.plan_tokens','150.75'],['firecrawl.period_token_equivalent','15.375']
 ])
})
