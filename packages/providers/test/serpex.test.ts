import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/index.ts'
import {collectSerpexPage} from '../serpex/adapter.ts'

const now='2026-12-01T03:04:05.000Z',key={apiKey:'sk_synthetic_test_only'}
function report(days:number){
 return {organization_id:'org_fixture_private',api_key:'private-key-name',period_days:days,effective_days:days,
  credits:{balance:10.5,totalUsed:19},statistics:{totalRequests:4,successfulRequests:3,failedRequests:1,noResultsRequests:2,engineStats:{search:3,crawl:1}},
  recent_requests:[{id:12,organizationId:'org_fixture_private',fromCache:false,contentRequested:true,query:'private report example'}]}
}
function fixture(replace?:(days:number,calls:number[])=>unknown){
 const calls:number[]=[]
 const fetcher:typeof fetch=async(input,init)=>{
  const url=new URL(String(input))
  assert.equal(url.origin,'https://api.serpex.dev');assert.equal(url.pathname,'/api/usage')
  assert.deepEqual([...url.searchParams.keys()],['days']);assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+key.apiKey)
  assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  const day=Number(url.searchParams.get('days'));calls.push(day)
  const output=replace?replace(day,calls):report(day)
  return output instanceof Response?output:Response.json(output)
 }
 return {calls,collect:()=>collectSerpexPage(findProvider('serpex')!,key,now,fetcher,()=>now)}
}
test('Serpex publishes one organization wallet, independent overlapping rolling gauges and a single bounded request sample',async()=>{
 const f=fixture(),p=await f.collect();assert.deepEqual(f.calls,[1,7,30])
 const by=(id:string)=>p.observations.filter(o=>o.metricId==='serpex.'+id)
 assert.deepEqual(by('remaining_credits').map(o=>o.value),['10.5']);assert.deepEqual(by('credits_used').map(o=>o.value),['19'])
 for(const day of f.calls){
  assert.equal(by('successful_'+day+'d')[0]?.value,'3')
  assert.deepEqual(by('product_requests_'+day+'d').map(o=>o.resourceId).sort(),['product/crawl','product/search'])
 }
 assert.equal(by('recent_sample_requests')[0]?.value,'1');assert.equal(by('recent_sample_cached_requests')[0]?.value,'0')
 assert.equal(by('recent_sample_content_requested')[0]?.value,'1')
 assert.ok(p.observations.every(o=>!o.currency&&!o.reportedDate&&!o.periodStart&&!o.periodEnd&&o.kind!=='cost'))
 assert.ok(!JSON.stringify(p).includes('private'));assert.equal(p.error,undefined)
})
test('Serpex isolates incomplete products, sample flags, and credit components without inventing zero or dropping other windows',async()=>{
 const f=fixture(d=>{const r=report(d);return {...r,credits:{balance:0,totalUsed:null},
  statistics:{...r.statistics,engineStats:d===7?{search:1}:r.statistics.engineStats},
  recent_requests:[{id:1,fromCache:false,contentRequested:'false'}]}}),p=await f.collect()
 assert.equal(p.observations.find(o=>o.metricId==='serpex.remaining_credits')?.value,'0')
 assert.ok(!p.observations.some(o=>o.metricId==='serpex.credits_used'||o.metricId==='serpex.product_requests_7d'||o.metricId==='serpex.recent_sample_content_requested'))
 assert.ok(p.observations.some(o=>o.metricId==='serpex.requests_7d'));assert.ok(p.sources?.some(s=>s.id==='serpex-products-7d'&&s.status==='unavailable'))
 assert.ok(p.sources?.some(s=>s.id==='serpex-recent-sample'&&s.status==='unavailable'))
})
test('Serpex rejects mixed organization evidence, invalid day echoes, explicit partials, and malformed request counts',async()=>{
 await assert.rejects(fixture(d=>({...report(d),organization_id:d===30?'other_org':'org_fixture_private'})).collect(),{code:'invalid_response'})
 for(const patch of [{period_days:9},{effective_days:0},{has_more:true},{error:'partial'}]){
  const p=await fixture(d=>d===7?{...report(d),...patch}:report(d)).collect()
  assert.ok(!p.observations.some(o=>o.metricId==='serpex.requests_7d'))
  assert.ok(p.observations.some(o=>o.metricId==='serpex.requests_30d'))
 }
 for(const change of [{successfulRequests:1},{noResultsRequests:4},{totalRequests:'4'}]){
  const p=await fixture(d=>({...report(d),statistics:{...report(d).statistics,...change}})).collect()
  assert.ok(!p.observations.some(o=>o.metricId==='serpex.requests_7d'));assert.ok(p.observations.some(o=>o.metricId==='serpex.remaining_credits'))
 }
})
test('Serpex independently retains native rolling counters when optional sibling counts are missing or invalid',async()=>{
 for(const stats of [{totalRequests:42},{totalRequests:42,successfulRequests:'not-a-number',failedRequests:1},
  {totalRequests:42,failedRequests:-1,noResultsRequests:3}]){
  const p=await fixture(d=>({...report(d),statistics:stats})).collect()
  assert.equal(p.observations.find(o=>o.metricId==='serpex.requests_7d')?.value,'42')
  assert.ok(p.sources?.some(s=>s.id==='serpex-usage-7d'&&s.status==='unavailable'))
  assert.ok(!p.observations.some(o=>o.metricId==='serpex.successful_7d'))
 }
})
test('Serpex preserves received 429 limits and stops on throttling or rejected credentials',async()=>{
 const f=fixture(d=>d===7?new Response(null,{status:429,headers:{'X-RateLimit-Limit':'25','X-RateLimit-Remaining':'0','Retry-After':'4'}}):report(d))
 const p=await f.collect();assert.deepEqual(f.calls,[1,7]);assert.equal(p.error,'rate_limited');assert.ok(p.retryAt)
 assert.equal(p.observations.find(o=>o.metricId==='serpex.requests_per_second_limit')?.value,'25')
 assert.equal(p.observations.find(o=>o.metricId==='serpex.requests_per_second_remaining')?.value,'0')
 assert.ok(p.observations.some(o=>o.metricId==='serpex.requests_1d'));assert.ok(!p.observations.some(o=>o.metricId==='serpex.requests_30d'))
 const denied=fixture(()=>new Response(null,{status:401}));await assert.rejects(denied.collect(),{code:'unauthorized'});assert.deepEqual(denied.calls,[1])
})
test('Serpex validates bounded native sample and keeps unsafe historical product names private',async()=>{
 const valid=await fixture(days=>({...report(days),statistics:{...report(days).statistics,engineStats:{search:2,'private-legacy-product':2}},
  recent_requests:[{id:1,fromCache:false,contentRequested:true,responseTime:0.25},{id:2,fromCache:true,contentRequested:false,responseTime:1.50}]})).collect()
 assert.equal(valid.observations.find(o=>o.metricId==='serpex.recent_sample_max_response_ms')?.value,'1.5')
 assert.ok(!JSON.stringify(valid).includes('private-legacy-product'))
 assert.ok(valid.observations.some(o=>/^product\/hash-[0-9a-f]{64}$/.test(o.resourceId)))
 const invalid=await fixture(days=>({...report(days),recent_requests:Array.from({length:5},(_,id)=>({id,fromCache:false,contentRequested:false}))})).collect()
 assert.ok(!invalid.observations.some(o=>o.metricId==='serpex.recent_sample_requests'))
 const empty=await fixture(days=>({...report(days),recent_requests:[],statistics:{totalRequests:0,successfulRequests:0,failedRequests:0,noResultsRequests:0,engineStats:{}}})).collect()
 assert.equal(empty.observations.find(o=>o.metricId==='serpex.recent_sample_requests')?.value,'0')
 assert.ok(!empty.observations.some(o=>o.metricId==='serpex.recent_sample_max_response_ms'))
 assert.ok(empty.refreshResourceMetrics?.some(r=>r.resourceId==='product'&&r.descendants&&r.metricIds.includes('serpex.product_requests_30d')))
})
test('Serpex accepts optional identity and explicit zero in complete product evidence and discards stale rate-window remainder',async()=>{
 const p=await fixture(d=>({...report(d),period_days:undefined,organization_id:undefined,
  statistics:{...report(d).statistics,engineStats:{search:4,crawl:0}}})).collect()
 assert.equal(p.observations.find(o=>o.metricId==='serpex.product_requests_7d'&&o.resourceId==='product/crawl')?.value,'0')
 assert.ok(p.refreshResourceMetrics?.some(r=>r.resourceId==='account'&&r.metricIds.includes('serpex.requests_per_second_remaining')))
 const conflict=await fixture(d=>({...report(d),organization_id:'org_b'})).collect()
 assert.ok(!conflict.observations.some(o=>o.metricId==='serpex.recent_sample_requests'))
 for(const echoed of [true,false]){
  await assert.rejects(fixture(d=>({...report(d),organization_id:echoed&&d>1?'org_b':undefined,
   recent_requests:[{id:9,fromCache:true,contentRequested:false,organizationId:d===1?'org_a':'org_b'}]})).collect(),{code:'invalid_response'})
 }
})
test('Serpex sample rejects future, out-of-order, out-of-window, malformed and explicitly incomplete members without hiding account reads',async()=>{
 const rows=[{createdAt:'2099-01-01T00:00:00Z'},{createdAt:'2026-09-12T00:00:00Z'},{createdAt:'yesterday'},
  {error:'partial result'},{isTruncated:true},{next_cursor:'next'}]
 for(const row of [...rows.map(r=>[r]),[{createdAt:'2026-11-30T18:00:00.000000001Z'},{createdAt:'2026-11-30T18:00:00.000000009Z'}]]){
  const p=await fixture(d=>({...report(d),recent_requests:row.map((r,id)=>({...r,id,fromCache:false,contentRequested:false}))})).collect()
  assert.ok(!p.observations.some(o=>o.metricId==='serpex.recent_sample_requests'))
  assert.ok(p.sources?.some(s=>s.id==='serpex-recent-sample'&&s.status==='unavailable'))
  assert.ok(p.observations.some(o=>o.metricId==='serpex.requests_1d'))
 }
})
test('Serpex preserves completed windows and service-wide retry timing after a 503',async()=>{
 const f=fixture(d=>d===7?new Response(null,{status:503,headers:{'Retry-After':'9'}}):report(d))
 const p=await f.collect()
 assert.deepEqual(f.calls,[1,7]);assert.equal(p.error,'upstream_error');assert.ok(p.retryAt)
 assert.ok(p.observations.some(o=>o.metricId==='serpex.remaining_credits'))
 assert.ok(!p.refreshResourceMetrics?.some(r=>r.metricIds.includes('serpex.requests_per_second_remaining')))
 assert.ok(p.sources?.some(s=>s.id==='serpex-usage-30d'&&s.status==='unavailable'))
})
test('Serpex publishes only the most recent equally complete wallet and preserves a complete older wallet',async()=>{
 for(const partial of [true,false]){
  const p=await fixture(d=>({...report(d),credits:{balance:d,totalUsed:partial&&d===30?null:100}})).collect()
  assert.deepEqual(p.observations.filter(o=>o.metricId==='serpex.remaining_credits').map(o=>o.value),[partial?'7':'30'])
 }
})
