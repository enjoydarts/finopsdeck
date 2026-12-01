import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {collectSerpapiPage} from '../serpapi/adapter.ts'
import {serpapiAccount} from '../serpapi/data.ts'
import {findProvider} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const key={apiKey:'serp-test-only+/='},at='2026-12-01T02:00:00.000Z',receipt='2026-12-01T02:00:02.123Z'
const snapshot={api_key:key.apiKey,account_email:'private@example.invalid',account_id:'private-identifier',account_status:'Active',plan_id:'bigdata',plan_name:'Private contract',
 plan_monthly_price:250.25,plan_renewal_date:'2027-02-28',searches_per_month:30000,plan_searches_left:5958,extra_credits:12,total_searches_left:5970,
 this_month_usage:24042,this_hour_searches:87,last_hour_searches:0,account_rate_limit_per_hour:6000}
function read(raw:unknown){return serpapiAccount(parseLosslessJson(JSON.stringify(raw)))}
const manifest=()=>findProvider('serpapi')!
function upstream(raw:Response,urls:string[]):typeof fetch{return async(input,init)=>{
 const url=new URL(String(input));urls.push(url.pathname)
 assert.equal(url.origin,'https://serpapi.com');assert.equal(url.pathname,'/account.json')
 assert.deepEqual([...url.searchParams],[['api_key',key.apiKey]])
 assert.equal(init?.method,'GET');assert.equal(init?.body,undefined);assert.equal(init?.redirect,'manual')
 assert.equal(new Headers(init?.headers).get('authorization'),null);return raw
}}

test('SerpApi issues one dedicated read and retains independent search, credit, quota and quoted USD amounts',async()=>{
 const paths:string[]=[]
 const page=await collectSerpapiPage(manifest(),key,at,upstream(Response.json(snapshot),paths),()=>receipt)
 assert.deepEqual(paths,['/account.json'])
 assert.deepEqual(page.observations.map(o=>o.value),['30000','5958','12','5970','24042','87','0','6000','250.25','1','1','1'])
 const quote=page.observations.find(o=>o.metricId==='serpapi.plan_price')!
 assert.deepEqual([quote.kind,quote.unit,quote.currency],['gauge','money','USD'])
 assert.ok(page.observations.every(o=>o.observedAt===receipt&&!o.reportedDate&&!o.periodStart&&!o.periodEnd&&!o.resetAt))
 assert.deepEqual(page.resources?.map(r=>r.id),['plan/bigdata','renewal/2027-02-28'])
 assert.ok(page.sources?.every(s=>s.status==='available'));assert.deepEqual(await mapCostRecords('serpapi','test',page.observations),[])
 assert.doesNotMatch(JSON.stringify(page),/private|serp-test|contract/i)
})

test('SerpApi accepts free and prepaid snapshots, sparse fields, large integers and unknown contractual plan names',()=>{
 const free=read({plan_id:'free',plan_monthly_price:0,extra_credits:0,plan_searches_left:0,this_hour_searches:0,plan_renewal_date:null})
 assert.deepEqual(free.points.map(p=>p[1]),['0','0','0','0','1'])
 assert.deepEqual(free.completedResourcePrefixes,['plan/','renewal/']);assert.deepEqual(free.resources,[{id:'plan/free',name:'free'}])
 const pool=read({extra_credits:3,plan_renewal_date:null})
 assert.deepEqual(pool.points,[['extra_credits','3',undefined]]);assert.deepEqual(pool.completedResourcePrefixes,['renewal/'])
 const sparse=serpapiAccount(parseLosslessJson('{"extra_credits":9007199254740993}'))
 assert.deepEqual(sparse.points,[['extra_credits','9007199254740993',undefined]]);assert.deepEqual(sparse.refreshResourceMetrics,[])
 const odd=read({plan_id:'private-client',plan_name:'private-identity',this_month_usage:30100,searches_per_month:30000,account_status:'Private status'})
 assert.deepEqual(odd.resources,[{id:'plan/unlisted',name:'unlisted'}]);assert.doesNotMatch(JSON.stringify(odd),/private/i)
 assert.deepEqual(odd.points.map(p=>p[1]),['30000','30100','1'])
})

test('SerpApi rejects ambiguous envelopes and isolates invalid fields without retiring unconfirmed inventory',()=>{
 for(const raw of [{},[],{...snapshot,error:'private'},{...snapshot,success:false},{...snapshot,serpapi_pagination:{}},{account_email:'private@foo.invalid'}])assert.throws(()=>read(raw),{code:'invalid_response'})
 const malformed=read({...snapshot,plan_monthly_price_currency:'EUR',this_hour_searches:0.1,plan_renewal_date:'2027-02-29',plan_id:{secret:'private'}})
 assert.ok(malformed.sources.filter(s=>s.error).length===3)
 assert.ok(malformed.points.some(([k])=>k==='extra_credits'));assert.ok(malformed.points.some(([k])=>k==='hourly_limit'))
 for(const id of ['plan_price','hourly_searches','renewal_scheduled','plan_tier'])assert.ok(!malformed.points.some(([k])=>k===id))
 assert.deepEqual(malformed.refreshResourceMetrics,[]);assert.deepEqual(malformed.completedResourcePrefixes,[])
 for(const raw of [{this_hour_searches:'2'},{extra_credits:-1},{plan_monthly_price:-10}])assert.throws(()=>read(raw),{code:'invalid_response'})
 assert.deepEqual(read({plan_renewal_date:'2028-02-29',extra_credits:0}).completedResourcePrefixes,['renewal/'])
})

test('SerpApi preserves sanitized permission and retry failures and never follows a URL from the service',async()=>{
 for(const [status,code] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[500,'upstream_error']] as const){
  const urls:string[]=[]
  await assert.rejects(collectSerpapiPage(manifest(),key,at,upstream(new Response('private-content',{status,headers:{'retry-after':'12'}}),urls)),cause=>{
   const e=cause as {code:string;retryAt?:number;sources:{error?:string}[]}
   assert.equal(e.code,code);assert.equal(e.sources.length,6);assert.ok(e.sources.every(s=>s.error===code))
   assert.doesNotMatch(JSON.stringify(e),/private|serp-test/);if(status===429)assert.ok(e.retryAt);return true
  })
  assert.deepEqual(urls,['/account.json'])
 }
})
