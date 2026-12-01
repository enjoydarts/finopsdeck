import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {accountUsage,keyUsage,logDay,organizationDay,usageEnvelope,tavilyHash} from '../tavily/data.ts'
import {collectTavilyPage,tavilyLatestDate} from '../tavily/adapter.ts'
import {findProvider} from '../src/index.ts'
const raw=(v:unknown)=>parseLosslessJson(JSON.stringify(v)),name='Équipe fictive',day='2026-11-29',at='2026-12-01T03:10:00Z'
const r=(cost:number,usage:number,count:number)=>({usage,request_count:count,paygo_cost_usd:cost})
const shape={organization:{name,filters:{start_date:day,end_date:day,project_id:null,depth:null}},
 totals:{...r(0.1234567,20,12),by_type:{search:r(0.10,10,9),extract:r(0,2,1)}},
 keys:[{key:'...Ab1cd',name:'private-key-name',...r(0.10,10,9),by_type:{search:r(0.10,10,9)}}]}
const logs={count:2,logs:[{timestamp:day+'T13:14:34.739037+00:00',endpoint:'search',depth:'advanced',response_time:1.5,credits:1.25,api_key:'****abcd',request_id:'req1'},
 {timestamp:day+'T00:00:00Z',endpoint:'research',depth:'mini',credits:0,request_id:'req2'}]}
const account={plan_usage:20,plan_limit:100,paygo_usage:5,paygo_limit:0,search_usage:12,extract_usage:0,current_plan:'Bootstrap'}
test('Tavily preserves separate plan, PAYGO, supplied key and native unlimited threshold without invented reset or capacity',()=>{
 const p=accountUsage(raw(account));assert.ok(p.some(([k,v])=>k==='paygo_limit'&&v==='0'))
 assert.ok(p.some(([k,v,s])=>k==='plan_tier'&&v==='1'&&s?.resourceId==='plan/bootstrap'))
 const k=keyUsage(raw({usage:0,limit:null,search_usage:0}),'key/example')
 assert.deepEqual(k.map(([key,v,s])=>[key,v,s?.resourceId,s?.quotaLimitKind]),[['key_used','0','key/example','unlimited'],['key_operation_credits','0','key/example/operation/search',undefined]])
 assert.equal(k[0]?.[2]?.resetAt,undefined)
 assert.throws(()=>usageEnvelope(raw({account,error:'private'})));assert.throws(()=>accountUsage(raw({...account,plan_usage:'19'})))
 assert.throws(()=>keyUsage(raw({usage:-1}),'key/example'))
})
test('Tavily native reporting-day USD, requests and credits remain separate from key and operation breakdowns',async()=>{
 const x=await organizationDay(raw(shape),name,day)
 assert.deepEqual(x.summary.map(([k,v,s])=>[k,v,s?.coverage,s?.reportedDate,s?.currency,s?.periodStart]),[
  ['daily_org_credits','20','account',day,undefined,undefined],['daily_org_requests','12','account',day,undefined,undefined],['daily_org_paygo_cost','0.1234567','account',day,'USD',undefined]])
 assert.ok(x.details.every(([, ,s])=>s?.coverage==='resource'));assert.ok(x.details.some(([k,v])=>k==='daily_org_segment_paygo_cost'&&v==='0'))
 assert.ok(!JSON.stringify(x).includes('Ab1cd'));assert.ok(!JSON.stringify(x).includes(name))
 const zero=await organizationDay(raw({...shape,totals:r(0,0,0),keys:[]}),name,day)
 assert.equal(zero.summary.find(([k])=>k==='daily_org_paygo_cost')?.[1],'0')
 for(const bad of [{...shape,organization:{name:'wrong',filters:shape.organization.filters}},{...shape,totals:r(0,0,0)},
  {...shape,organization:{name,filters:{...shape.organization.filters,project_id:'one'}}},{...shape,next:'more'}]){
  await assert.rejects(organizationDay(raw(bad),name,day),{code:'invalid_response'})
 }
 const collision=await organizationDay(raw({...shape,keys:[...shape.keys,...shape.keys]}),name,day)
 assert.equal(collision.breakdownError?.code,'invalid_response');assert.ok(!collision.details.some(([, ,s])=>s?.resourceId?.includes('key-group')))
})
test('Tavily log count checks the unique, ordered, bounded result and handles credits independently',()=>{
 const points=logDay(raw(logs),day);assert.equal(points.find(([k])=>k==='daily_log_credits')?.[1],'1.25')
 assert.equal(points.find(([k])=>k==='daily_log_requests')?.[1],'2')
 assert.ok(points.some(([k,v,s])=>k==='daily_log_segment_credits'&&v==='0'&&s?.resourceId==='operation/research/depth/mini'))
 assert.ok(points.some(([id,v,s])=>id==='daily_log_segment_response_seconds'&&v==='1.5'&&s?.resourceId==='operation/search'))
 assert.ok(!points.some(([id])=>id==='daily_log_response_seconds'))
 assert.deepEqual(logDay(raw({count:0,logs:[]}),day),[])
 const partial=logDay(raw({...logs,logs:[logs.logs[0],{...logs.logs[1],credits:null}]}),day)
 assert.ok(!partial.some(([k])=>k==='daily_log_credits'));assert.ok(partial.some(([k])=>k==='daily_log_requests'))
 for(const bad of [{...logs,count:3},{...logs,logs:[logs.logs[0],logs.logs[0]]},{...logs,logs:[...logs.logs].reverse()},
  {...logs,logs:[logs.logs[0],{...logs.logs[1],timestamp:'2026-11-28T23:59:59Z'}]},{...logs,has_more:true}])assert.throws(()=>logDay(raw(bad),day),{code:'invalid_response'})
 assert.throws(()=>logDay(raw({logs:Array(1000).fill(logs.logs[0]),count:1000}),day),{code:'response_too_large'})
})
const manifest=findProvider('tavily')!,credentials={apiKey:'fixture-tavily-token',organizationName:name}
function fetcher(calls:string[],overrides:Record<string,unknown>={}):typeof fetch{return async(input,init)=>{
 const url=new URL(String(input)),path=url.pathname;calls.push(path)
 assert.equal(url.origin,'https://api.tavily.com');assert.equal(url.search,'');assert.equal(init?.redirect,'manual')
 const headers=new Headers(init?.headers);assert.equal(headers.get('Authorization'),'Bearer '+credentials.apiKey);assert.ok(!headers.has('X-Project-ID'))
 if(path==='/usage'){assert.equal(init?.method,'GET');assert.equal(init?.body,undefined)}
 else{assert.equal(init?.method,'POST');assert.equal(headers.get('Content-Type')?.split(';')[0],'application/json')
  const b=JSON.parse(String(init?.body));assert.deepEqual(b,path==='/logs'?{start_date:day,end_date:day,limit:1000,filter_by_api_key:false}:{organization_name:name,start_date:day,end_date:day})}
 const all:Record<string,unknown>={'/usage':{key:{usage:1,limit:null,search_usage:0},account},'/logs':logs,'/org-usage':shape}
 const data=Object.hasOwn(overrides,path)?overrides[path]:all[path];assert.ok(data);return data instanceof Response?data:Response.json(data)
}}
test('Tavily normal collection reads all workspaces using the owner’s key without applying key or project filters',async()=>{
 const calls:string[]=[],page=await collectTavilyPage(manifest,credentials,at,fetcher(calls),undefined,()=>'2026-12-01T04:00:00Z')
 assert.deepEqual(calls,['/usage','/logs','/org-usage']);assert.equal(page.error,undefined)
 const q=page.observations.find(p=>p.metricId==='tavily.daily_org_paygo_cost')!;assert.equal(q.value,'0.1234567');assert.equal(q.kind,'cost');assert.deepEqual(q.costEvidence,{reportSource:'tavily-organization-usage'})
 assert.equal(q.resourceId,'organization/'+await tavilyHash('organization',name));assert.equal(q.reportedDate,day);assert.equal(q.periodStart,undefined)
 assert.equal(page.observations.filter(o=>o.kind==='cost').length,1);assert.ok(page.observations.every(o=>o.observedAt==='2026-12-01T04:00:00.000Z'))
 assert.doesNotMatch(JSON.stringify(page),/private|Ab1cd|abcd|req1|fixture-tavily|Équipe/)
 const hc:string[]=[],historical=await collectTavilyPage(manifest,credentials,at,fetcher(hc),day)
 assert.deepEqual(hc,['/logs','/org-usage']);assert.ok(historical.observations.every(o=>o.reportedDate===day));assert.equal(historical.refreshResourceMetrics,undefined)
 assert.equal(tavilyLatestDate(Date.parse(at)),day)
 await assert.rejects(collectTavilyPage(manifest,credentials,at,fetcher([]),'2026-11-30'),{code:'invalid_timestamp'})
})
test('Tavily paid and enterprise denial, throttling and missing dated evidence preserve independent account data',async()=>{
 const simple={apiKey:credentials.apiKey},calls:string[]=[],page=await collectTavilyPage(manifest,simple,at,fetcher(calls,{'/logs':new Response(null,{status:403})}))
 assert.deepEqual(calls,['/usage','/logs']);assert.ok(page.observations.some(o=>o.metricId==='tavily.plan_used'));assert.equal(page.error,undefined)
 assert.equal(page.sources?.find(s=>s.id==='tavily-logs')?.restriction,'plan_required')
 const denied=await collectTavilyPage(manifest,credentials,at,fetcher([],{'/org-usage':new Response(null,{status:403})}))
 assert.equal(denied.sources?.find(s=>s.id==='tavily-org')?.restriction,undefined)
 await assert.rejects(collectTavilyPage(manifest,simple,at,fetcher([],{'/logs':new Response(null,{status:403})}),day),{code:'unauthorized'})
 const limited=await collectTavilyPage(manifest,credentials,at,fetcher([],{'/org-usage':new Response(null,{status:429,headers:{'retry-after':'60'}})}))
 assert.equal(limited.error,'rate_limited');assert.ok(limited.retryAt);assert.equal(limited.observations.filter(o=>o.kind==='cost').length,0)
 const empty=await collectTavilyPage(manifest,simple,at,fetcher([],{'/logs':{count:0,logs:[]}}),day)
 assert.equal(empty.error,undefined);assert.deepEqual(empty.observations,[]);assert.equal(empty.sources?.[0]?.status,'no_data')
})

test('Tavily independently preserves native organization totals and validated details on incomplete breakdowns',async()=>{
 const validKey=shape.keys[0]!
 const malformedKey={...validKey,key:'...Other',request_count:'3'}
 for(const report of [
  {...shape,keys:undefined},
  {...shape,keys:[validKey,malformedKey]},
  {...shape,keys:[{...validKey,by_type:{search:r(0.11,10,9)}}]},
  {...shape,keys:[validKey],totals:{...shape.totals,by_type:{...shape.totals.by_type,crawl:{request_count:'3'}}}}
 ]){
  const page=await collectTavilyPage(manifest,credentials,at,fetcher([],{'/org-usage':report}),day)
  assert.equal(page.sources?.find(s=>s.id==='tavily-org')?.status,'available')
  assert.equal(page.sources?.find(s=>s.id==='tavily-org-breakdown')?.status,'unavailable')
  assert.equal(page.observations.find(p=>p.metricId==='tavily.daily_org_paygo_cost')?.value,'0.1234567')
  assert.ok(page.observations.some(p=>p.resourceId.endsWith('/operation/extract')))
  assert.equal(page.observations.some(p=>p.resourceId.includes('/key-group/')),report.keys!==undefined)
 }
})

test('Tavily validates the full precision of RFC3339 log order across UTC offsets',()=>{
 const timed=(a:string,b:string)=>raw({...logs,logs:[{...logs.logs[0],timestamp:day+a},{...logs.logs[1],timestamp:day+b}]})
 assert.throws(()=>logDay(timed('T13:00:00.000100+01:00','T12:00:00.000999Z'),day),{code:'invalid_response'})
 assert.ok(logDay(timed('T13:00:00.000999+01:00','T12:00:00.000100Z'),day).length)
 assert.throws(()=>logDay(timed('T13:00:00.1234567890Z','T12:00:00Z'),day),{code:'invalid_response'})
})
