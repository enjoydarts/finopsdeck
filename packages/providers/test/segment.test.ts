import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory} from '../src/index.ts'
const at='2026-03-01T12:00:00Z',date='2026-02-28',dayStart=date+'T00:00:00.000Z',dayEnd='2026-03-01T00:00:00.000Z'
const credentials={site:'eu1.api.segmentapis.com',apiKey:'synthetic-token'},id='Source12c3'
const mtu={identified:'36',anonymous:'19',anonymousIdentified:'7',neverIdentified:'5',timestamp:date+'T18:00:00Z',
 periodStart:Date.parse('2026-02-01T00:00:00Z')/1000,periodEnd:Date.parse(dayEnd)/1000}
function response(rows:string,items:unknown[],more:Record<string,unknown>={}){return {data:{[rows]:items,pagination:{current:'MA==',...more}}}}
function event(source=false,actualId='nativeWorkspace'){
 return {data:{path:'/observability/event_volume/v2.json',query:{workspaceId:actualId,startTime:dayStart,endTime:dayEnd,granularity:'DAY',...(source?{groupBy:['source']}:{})},
  result:[{...(source?{source:{id,name:'private-project-name',slug:'private-slug'}}:{}),total:11,series:[{time:dayStart,count:11}]}],pagination:{current:'MA==',totalEntries:1}}}
}
function upstream(changes:Record<string,unknown>={},calls:URL[]=[]):typeof fetch{
 return async(input,init)=>{
  const u=new URL(String(input))
  assert.equal(u.origin,'https://eu1.api.segmentapis.com');assert.equal(init?.method,'GET')
  assert.equal(init?.redirect,'manual');assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic-token');calls.push(u)
  const source=u.pathname.includes('/sources/')||u.searchParams.has('groupBy')
  const key=(source?'source-':'workspace-')+(u.pathname.includes('api-calls')?'api-calls':u.pathname.includes('mtu')?'mtu':'event-volume')
  assert.equal(u.searchParams.get('pagination.count'),'1000')
  if(key.endsWith('event-volume')){
   assert.equal(u.pathname,'/events/volume');assert.equal(u.searchParams.get('granularity'),'DAY')
   assert.equal(u.searchParams.get('startTime'),dayStart);assert.equal(u.searchParams.get('endTime'),dayEnd)
   assert.equal(u.searchParams.get('groupBy'),source?'source':null)
  }else assert.equal(u.searchParams.get('period'),'2026-02-01')
  const api={timestamp:date+'T18:00:00Z',apiCalls:'9007199254740993'}
  const body=changes[key]??(key.endsWith('event-volume')?event(source):key.endsWith('api-calls')?
   response(source?'dailyPerSourceAPICallsUsage':'dailyWorkspaceAPICallsUsage',[{...api,...(source?{sourceId:id}:{})}]):
   response(source?'dailyPerSourceMTUUsage':'dailyWorkspaceMTUUsage',[{...mtu,...(source?{sourceId:id}:{})}]))
  return body instanceof Response?body:Response.json(body)
 }
}
test('Segment monthly counters preserve native users, UTC timestamps and MTU periods apart from validated daily events',async()=>{
 const calls:URL[]=[]
 const page=await collectProviderPage('segment',credentials,at,undefined,upstream({},calls))
 assert.equal(page.error,undefined);assert.equal(calls.length,6)
 const find=(key:string)=>page.observations.find(p=>p.metricId==='segment.'+key)
 assert.deepEqual([find('identified_users')?.value,find('anonymous_users')?.value,find('anonymous_identified_users')?.value,find('monthly_tracked_users')?.value],['36','19','7','41'])
 assert.deepEqual([find('monthly_tracked_users')?.periodStart,find('monthly_tracked_users')?.periodEnd,find('monthly_tracked_users')?.reportedDate],['2026-02-01T00:00:00.000Z',dayEnd,date])
 assert.equal(find('month_api_calls')?.value,'9007199254740993');assert.equal(find('month_api_calls')?.periodStart,undefined)
 assert.equal(find('source_monthly_tracked_users')?.resourceId,'source/'+id)
 assert.deepEqual([find('daily_valid_events')?.value,find('daily_valid_events')?.periodStart,find('daily_valid_events')?.periodEnd],['11',dayStart,dayEnd])
 assert.equal(find('source_daily_valid_events')?.value,'11');assert.ok(!JSON.stringify(page).includes('private'))
 assert.ok(page.observations.every(p=>p.unit!=='money'&&p.kind!=='cost'))
})
test('Segment rejects duplicate sources and pagination drift, retains independent workspace history at receipt midnight',async()=>{
 const p=await collectProviderHistory('segment',credentials,date,at,upstream({'source-mtu':response('dailyPerSourceMTUUsage',[{...mtu,sourceId:id},{...mtu,sourceId:id}]),
  'workspace-event-volume':{data:{...event().data,query:{...event().data.query,sourceId:['filtered']}}}}),undefined,()=>'2026-03-02T00:00:00Z')
 assert.equal(p.error,'invalid_response')
 assert.equal(p.sources?.find(s=>s.id==='segment-source-mtu')?.status,'unavailable')
 assert.equal(p.sources?.find(s=>s.id==='segment-workspace-event-volume')?.status,'unavailable')
 assert.ok(p.observations.some(o=>o.metricId==='segment.monthly_tracked_users'&&o.reportedDate===date&&o.observedAt==='2026-03-02T00:00:00.000Z'))
 const missing=await collectProviderHistory('segment',credentials,date,at,upstream({'workspace-api-calls':response('dailyWorkspaceAPICallsUsage',[]),
  'workspace-mtu':response('dailyWorkspaceMTUUsage',[{...mtu,identified:36}]),'workspace-event-volume':{data:{...event().data,result:[],pagination:{current:'MA==',totalEntries:0}}}}))
 assert.equal(missing.sources?.find(s=>s.id==='segment-workspace-api-calls')?.status,'no_data')
 assert.equal(missing.sources?.find(s=>s.id==='segment-workspace-mtu')?.status,'unavailable')
 assert.ok(!missing.observations.some(o=>['segment.identified_users','segment.daily_valid_events','segment.month_api_calls'].includes(o.metricId)))
})

test('Segment follows opaque source cursors, validates the complete family and preserves explicit zero',async()=>{
 const callFixture=(pagination:Record<string,unknown>,sourceId:string)=>response('dailyPerSourceAPICallsUsage',[
  {sourceId,timestamp:date+'T06:00:00Z',apiCalls:'0'}
 ],pagination)
 const pages:string[]=[]
 const read:typeof fetch=async(input,init)=>{
  const u=new URL(String(input))
  if(u.pathname!=='/usage/api-calls/sources/daily')return upstream()(input,init)
  const c=u.searchParams.get('pagination.cursor');pages.push(c??'initial')
  if(c==='cursor/2+')return Response.json(callFixture({current:c,previous:'first=',next:null,totalEntries:2},'source-b'))
  assert.equal(c,null)
  return Response.json(callFixture({current:'first=',previous:null,next:'cursor/2+',totalEntries:2},'source-a'))
 }
 const result=await collectProviderPage('segment',credentials,at,undefined,read)
 assert.equal(result.error,undefined);assert.deepEqual(pages,['initial','cursor/2+'])
 assert.deepEqual(result.observations.filter(o=>o.metricId==='segment.source_month_api_calls').map(o=>[o.resourceId,o.value]),[['source/source-a','0'],['source/source-b','0']])
 assert.ok(result.refreshResourceMetrics?.some(r=>r.resourceId==='source'&&r.descendants&&r.metricIds.includes('segment.source_month_api_calls')))
 for(const mode of ['duplicate','loop','total','budget'] as const){
  let requests=0
  const bad:typeof fetch=async(input,init)=>{
   const u=new URL(String(input));if(u.pathname!=='/usage/api-calls/sources/daily')return upstream()(input,init)
   const index=requests++,current='c'+index,next=mode==='budget'?'c'+(index+1):index===0?'c1':mode==='loop'?'c0':null
   return Response.json(callFixture({current,previous:index?'c'+(index-1):null,next,...(mode==='total'?{totalEntries:index?6:5}:{})},mode==='duplicate'?'one':'s'+index))
  }
  const page=await collectProviderPage('segment',credentials,at,undefined,bad)
  assert.equal(requests,mode==='budget'?3:2);assert.equal(page.error,mode==='budget'?'response_too_large':'invalid_response')
  assert.ok(page.observations.some(o=>o.metricId==='segment.month_api_calls'));assert.ok(!page.observations.some(o=>o.metricId==='segment.source_month_api_calls'))
  assert.ok(!page.refreshResourceMetrics?.some(r=>r.metricIds.includes('segment.source_month_api_calls')))
 }
})
test('Segment verifies scope, event dates, billing windows, native integer types and source denial independently',async()=>{
 const p=await collectProviderPage('segment',credentials,at,undefined,upstream({
   'source-event-volume':event(true,'another-workspace'),'source-api-calls':new Response(null,{status:403}),
   'workspace-mtu':response('dailyWorkspaceMTUUsage',[{...mtu,periodStart:mtu.periodEnd}]),
   'workspace-api-calls':{data:{dailyWorkspaceAPICallsUsage:[],pagination:{current:'page'}},errors:[{code:'partial'}]}
 }))
 assert.ok(p.sources?.filter(s=>s.status==='unavailable').length===4)
 assert.ok(p.observations.every(o=>o.metricId==='segment.daily_valid_events'||o.metricId.startsWith('segment.source_')&&o.metricId!=='segment.source_daily_valid_events'))
 for(const bad of [{total:'11'},{series:[{time:dayEnd,count:11}]},{series:[{time:dayStart,count:10}]},{series:[],total:0}]){
  const e=event(),badEvent={data:{...e.data,result:[{...e.data.result[0],...bad}]}}
  const result=await collectProviderPage('segment',credentials,at,undefined,upstream({'workspace-event-volume':badEvent}))
  assert.equal(result.sources?.find(s=>s.id==='segment-workspace-event-volume')?.status,'unavailable')
 }
 const native=event()
 const positive=await collectProviderPage('segment',credentials,at,undefined,upstream({
   'workspace-event-volume':{data:{path:native.data.path,query:{...native.data.query,sourceId:[]},result:[{total:0,series:[{time:dayStart,count:0}]}]}},
   'source-mtu':new Response(null,{status:429,headers:{'Retry-After':'30'}})
 }))
 assert.equal(positive.error,'rate_limited')
 assert.equal(positive.observations.find(o=>o.metricId==='segment.daily_valid_events')?.value,'0')
 assert.ok(positive.retryAt)
})
