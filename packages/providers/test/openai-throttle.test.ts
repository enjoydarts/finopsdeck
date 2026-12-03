import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/catalog.ts'
import {collectOpenAIPage} from '../openai/collection.ts'

const manifest=findProvider('openai')!,credentials={apiKey:'synthetic-openai-rate-test'}
const now='2026-12-01T18:00:00.000Z',costs='/v1/organization/costs'
function mockReport(url:URL){
 if(url.pathname.endsWith('/spend_limit'))return new Response(null,{status:404})
 if(url.pathname.endsWith('/spend_alerts'))return Response.json({object:'list',has_more:false,data:[]})
 const end=Number(url.searchParams.get('end_time')),start=end-86400,results:object[]=[]
 if(url.pathname.endsWith('/usage/completions'))results.push({object:'organization.usage.completions.result',input_tokens:42})
 if(url.pathname===costs)results.push({object:'organization.costs.result',amount:{currency:'usd',value:'0.000000000000012345'}})
 return Response.json({object:'page',has_more:false,next_page:null,data:[{object:'bucket',start_time:start,end_time:end,results}]})
}
test('OpenAI preserves the first pass and retries only the throttled source across midnight',async()=>{
 const calls:URL[]=[]
 const denied:typeof fetch=async input=>{
  const url=new URL(String(input));calls.push(url)
  return url.pathname===costs?new Response(null,{status:429,headers:{'x-ratelimit-remaining-requests':'0','x-ratelimit-reset-requests':'2m3.5s'}}):mockReport(url)
 }
 const start=Date.now(),first=await collectOpenAIPage(manifest,credentials,now,denied)
 assert.equal(calls.length,14);assert.equal(calls.at(-1)?.pathname,costs)
 assert.equal(first.error,'rate_limited');assert.ok(first.retryAt!>=start+123500);assert.ok(first.nextCursor)
 assert.ok(first.observations.some(p=>p.metricId==='openai.daily_completion_input_tokens'&&p.value==='42'))
 assert.ok(!first.refreshMetricIds?.includes('openai.daily_cost'))
 assert.equal(first.completedDailyCostWindow,undefined)
 const next=await collectOpenAIPage(manifest,credentials,'2026-12-02T01:00:00Z',async input=>{const u=new URL(String(input));calls.push(u);return mockReport(u)},first.nextCursor)
 assert.equal(calls.length,15);assert.equal(calls.at(-1)?.href,calls.at(-2)?.href)
 assert.deepEqual(next.completedDailyCostWindow,{start:'2026-10-31',end:'2026-12-01'})
 assert.equal(next.nextCursor,undefined);assert.deepEqual(next.observations.map(v=>[v.metricId,v.value]),[['openai.daily_cost','0.000000000000012345']])
})
test('OpenAI stops all other traffic immediately at a first read 429, retaining a durable day cursor',async()=>{
 const calls:URL[]=[]
 const fetcher:typeof fetch=async input=>{calls.push(new URL(String(input)));return new Response(null,{status:429})}
 const day='2026-11-25'
 const one=await collectOpenAIPage(manifest,credentials,now,fetcher,undefined,day)
 assert.equal(one.error,'rate_limited');assert.equal(one.observations.length,0);assert.equal(calls.length,1);assert.ok(one.nextCursor)
 const again=await collectOpenAIPage(manifest,credentials,now,fetcher,one.nextCursor,day)
 assert.equal(again.nextCursor,one.nextCursor);assert.equal(calls.length,2);assert.equal(calls[0]?.href,calls[1]?.href)
 for(const [cursor,date] of [[one.nextCursor,'2026-11-26'],[one.nextCursor,undefined],['foreign',day]] as const){
  await assert.rejects(collectOpenAIPage(manifest,credentials,now,fetcher,cursor,date),{code:'unsupported_cursor'})
 }
 assert.equal(calls.length,2)
})
test('OpenAI report transport keeps billing-related 429 separate and obtains only bounded delay information',async()=>{
 const endpoint={auth:'bearer',path:costs} as const
 for(const code of ['insufficient_quota','organization_spend_limit_exceeded','project_spend_limit_exceeded','organization_usage_limit_exceeded','credit_balance_exhausted']){
  const reader=createProviderHttp(manifest,endpoint,credentials,async()=>Response.json({error:{code,message:'sensitive vendor detail'}},{status:429,headers:{'retry-after':'100'}}))
  await assert.rejects(reader.get(),e=>{assert.match(String(e),/billing_limit/);assert.doesNotMatch(String(e),/sensitive/);return true})
 }
 const started=Date.now()
 const read=createProviderHttp(manifest,endpoint,credentials,async()=>new Response(null,{status:429,headers:{'retry-after':'1','x-ratelimit-reset-requests':'2s350ms','x-ratelimit-remaining-requests':'0'}}))
 await assert.rejects(read.get(),(e:unknown)=>{assert.ok(e&&typeof e==='object'&&'retryAt' in e&&typeof e.retryAt==='number'&&e.retryAt>=started+2350);return true})
})

test('OpenAI reads healthy sources serially and retains independent settings diagnostics',async()=>{
 let active=0,peak=0,calls=0
 const p=await collectOpenAIPage(manifest,credentials,now,async input=>{
  calls++;active++;peak=Math.max(active,peak)
  await Promise.resolve()
  active--;return mockReport(new URL(String(input)))
 })
 assert.equal(peak,1);assert.equal(calls,14);assert.equal(p.error,undefined);assert.equal(p.nextCursor,undefined)
 assert.deepEqual(p.sources?.find(s=>s.id.endsWith('/spend_limit')),{id:'/v1/organization/spend_limit',status:'unavailable',error:'upstream_error'})
 assert.ok(!p.refreshMetricIds?.includes('openai.monthly_spend_limit'))
})
test('OpenAI pauses an overloaded report without labeling it as exhausted spend or quota',async()=>{
 const calls:string[]=[],start=Date.now()
 const p=await collectOpenAIPage(manifest,credentials,now,async input=>{
  const u=new URL(String(input));calls.push(u.pathname)
  return u.pathname.endsWith('/file_search_calls')?new Response(null,{status:503,headers:{'retry-after':'60'}}):mockReport(u)
 })
 assert.equal(calls.at(-1),'/v1/organization/usage/file_search_calls')
 assert.equal(p.error,'upstream_error');assert.ok(p.nextCursor);assert.ok(p.retryAt!>=start+60_000)
 assert.ok(p.observations.some(o=>o.metricId==='openai.daily_completion_input_tokens'))
 assert.ok(!p.refreshMetricIds?.includes('openai.daily_file_search_requests'))
})
test('OpenAI stops on a documented billing limit without scheduling the temporary-throttle cursor',async()=>{
 const calls:string[]=[]
 await assert.rejects(collectOpenAIPage(manifest,credentials,now,async input=>{
  calls.push(String(input))
  return Response.json({error:{code:'credit_balance_exhausted',message:'private'}},{status:429,headers:{'Retry-After':'3'}})
 }),{code:'billing_limit',httpStatus:429,retryAt:undefined})
 assert.equal(calls.length,1)
})
