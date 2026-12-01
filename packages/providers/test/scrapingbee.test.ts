import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {collectScrapingBeePage,scrapingBeeUsagePage} from '../scrapingbee/adapter.ts'
import {findProvider} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const manifest=findProvider('scrapingbee')!,key={apiKey:'sb-fixture-only'},at='2026-12-01T09:00:00Z',receipt='2026-12-01T09:00:03.123Z'
const data={max_api_credit:40,used_api_credit:39,max_concurrency:5,current_concurrency:0,renewal_subscription_date:'2027-01-02T10:00:01.134716'}
const wire=(value:unknown)=>parseLosslessJson(JSON.stringify(value))
const read=(v:unknown)=>scrapingBeeUsagePage(wire(v),manifest,at,()=>receipt)
const fixture=(calls:string[],response:Response):typeof fetch=>async(input,init)=>{
 const url=new URL(String(input));calls.push(url.href)
 assert.equal(url.href,'https://app.scrapingbee.com/api/v1/usage');assert.equal(init?.method,'GET');assert.equal(init?.body,undefined);assert.equal(init?.redirect,'manual')
 assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+key.apiKey);return response
}
test('ScrapingBee only sends the fixed reporting GET and shares lossless decoding with the MCP usage tool',async()=>{
 const calls:string[]=[],page=await collectScrapingBeePage(manifest,key,at,fixture(calls,Response.json(data)),()=>receipt)
 assert.equal(calls.length,1);assert.deepEqual(page,read(data));assert.equal(page.error,undefined)
 const expected=[['credit_limit','40'],['credits_used','39'],['remaining_credits','1'],['concurrency_limit','5'],['concurrent_requests','0'],['renewal_scheduled','1']]
 assert.deepEqual(page.observations.map(o=>[o.metricId.split('.')[1],o.value]),expected)
 const scope='renewal/2027-01-02T10:00:01.134716Z'
 assert.equal(page.observations.at(-1)?.resourceId,scope);assert.deepEqual(page.resources,[{id:scope,name:'2027-01-02 10:00:01.134716 UTC'}])
 assert.ok(page.observations.every(o=>o.observedAt===receipt&&o.resetAt===undefined&&o.periodEnd===undefined&&o.reportedDate===undefined&&!o.currency))
 assert.deepEqual(await mapCostRecords('scrapingbee','fixture',page.observations),[])
 assert.ok(!JSON.stringify(page).includes(key.apiKey))
 const offset=read({...data,renewal_subscription_date:'2027-01-02T01:00:00.0004+02:00'})
 assert.equal(offset.resources?.[0]?.id,'renewal/2027-01-01T23:00:00.0004Z')
})
test('ScrapingBee distinguishes true zero, incomplete snapshots and reported usage above the current allowance',()=>{
 const full=read({max_api_credit:0,used_api_credit:0,max_concurrency:0,current_concurrency:0,renewal_subscription_date:null})
 assert.ok(full.observations.every(p=>p.value==='0'));assert.deepEqual(full.completedResourcePrefixes,['renewal/'])
 assert.ok(full.refreshResourceMetrics?.some(r=>r.resourceId==='renewal'&&r.descendants));assert.deepEqual(full.resources,[])
 const sparse=read({used_api_credit:0});assert.deepEqual(sparse.observations.map(o=>o.metricId),['scrapingbee.credits_used'])
 assert.equal(sparse.resources,undefined);assert.deepEqual(sparse.refreshResourceMetrics,[])
 const over=read({used_api_credit:42,max_api_credit:40,current_concurrency:7,max_concurrency:5})
 assert.deepEqual(over.observations.map(p=>p.value),['40','42','5','7']);assert.deepEqual(over.refreshResourceMetrics,[{resourceId:'account',metricIds:['scrapingbee.remaining_credits']}])
 const wide=scrapingBeeUsagePage(parseLosslessJson('{"max_api_credit":9007199254741003,"used_api_credit":9007199254740993}'),manifest,at)
 assert.equal(wide.observations.find(o=>o.metricId==='scrapingbee.remaining_credits')?.value,'10')
})
test('ScrapingBee rejects error and pagination envelopes and keeps independently valid counters during field errors',()=>{
 for(const bad of [{},[],{success:false,...data},{error:'private',...data},{...data,next:'/other'},{credits:14},{renewal_subscription_date:'2027-02-01T00:00:00'}]){
  assert.throws(()=>read(bad),{code:'invalid_response'})
 }
 const bad=read({...data,max_api_credit:'40',renewal_subscription_date:'2027-02-31T14:00:00'})
 assert.equal(bad.error,'invalid_response');assert.deepEqual(bad.observations.map(o=>o.metricId),['scrapingbee.credits_used','scrapingbee.concurrency_limit','scrapingbee.concurrent_requests'])
 assert.equal(bad.resources,undefined);assert.ok(!bad.refreshResourceMetrics?.length)
 assert.equal(bad.sources?.find(s=>s.id==='scrapingbee-concurrency')?.status,'available')
 for(const malformed of [-1,0.2])assert.throws(()=>read({max_concurrency:malformed}),{code:'invalid_response'})
})
test('ScrapingBee preserves sanitized authentication and rate responses across all report families',async()=>{
 for(const [status,code] of [[401,'unauthorized'],[429,'rate_limited'],[500,'upstream_error']] as const){
  const calls:string[]=[]
  await assert.rejects(collectScrapingBeePage(manifest,key,at,fixture(calls,new Response('private error',{status,headers:{'retry-after':'60'}}))),e=>{
   const error=e as {code:string;retryAt?:number;sources:{status:string}[]}
   assert.equal(error.code,code);assert.equal(error.sources.length,3);assert.ok(error.sources.every(s=>s.status==='unavailable'));assert.doesNotMatch(JSON.stringify(error),/private/)
   if(status===429)assert.ok(error.retryAt);return true
  })
  assert.equal(calls.length,1)
 }
})
