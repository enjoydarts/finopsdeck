import test from 'node:test'
import assert from 'node:assert/strict'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {account,jobs,parsers,projects} from '../scraperapi/data.ts'
const at='2026-12-01T12:00:00.000Z',jobId='6f933838-ec57-43cd-8e49-d8652716ddf8'
const doc=(v:unknown)=>parseLosslessJson(JSON.stringify(v))
test('ScraperAPI account distinguishes native requests, credit balance and actual cycle start',()=>{
 const points=account(doc({requestCount:33,failedRequestCount:2,requestLimit:50,burst:1,concurrentRequests:0,concurrencyLimit:4,creditsLeft:12.5,plan:'Hobby',subscriptionDate:'2026-11-05T12:00:00+01:00',email:'private@example.test'}),at)
 assert.equal(points.find(([k])=>k==='remaining_credits')?.[1],'12.5')
 assert.equal(points.find(([k])=>k==='request_count')?.[2]?.periodStart,'2026-11-05T11:00:00.000Z')
 assert.ok(points.every(([, ,v])=>!v?.periodEnd))
 assert.equal(points.find(([k])=>k==='concurrent_requests')?.[1],'0')
 assert.ok(!JSON.stringify(points).includes('example.test'))
 assert.throws(()=>account(doc({error:'denied',requestCount:0}),at))
 assert.throws(()=>account(doc({requestCount:-1}),at))
 assert.throws(()=>account(doc({requestCount:0,isComplete:false}),at))
 assert.throws(()=>account(doc({requestCount:3,subscriptionDate:'2099-12-31T00:00:00Z'}),at))
 assert.equal(account(doc({requestCount:1,credits:100}),at).length,1)
})
test('ScraperAPI protects native inventory from partial envelopes, duplicates and mixed project ownership',()=>{
 const id='cb3b61c7-8f9b-416d-8922-1dfea62s567j'
 assert.equal(parsers(doc([{id,status:'FINISHED',version:0,error:'private',name:'private'}]),at).ids.length,1)
 assert.throws(()=>parsers(doc({items:[],has_more:true}),at))
 assert.throws(()=>projects(doc([{id:2},{id:'2'}]),at))
 assert.throws(()=>projects(doc([{id:'02'}]),at))
 assert.throws(()=>jobs(doc([{id:jobId,projectId:31}]),'30',at))
 assert.throws(()=>jobs(doc([{id:jobId,projectId:30,createdAt:'2099-01-01T00:00:00Z'}]),'30',at))
 const data=jobs(doc([{id:jobId,projectId:30,credits:0,status:'cancelled',createdAt:'2026-11-01T01:00:00Z',finishedAt:'2026-11-01T01:01:00Z',resultUrl:'https://private.test',errorReportUrl:'https://private.test/errors'}]),'30',at)
 assert.equal(data.points.find(([k])=>k==='job_duration_seconds')?.[1],'60')
 assert.equal(data.points.find(([k])=>k==='job_credits')?.[1],'0')
 assert.ok(!data.points.some(([k])=>k==='job_failed_tasks'))
 assert.ok(!JSON.stringify(data).includes('private.test'))
})

import {collectScraperapiPage} from '../scraperapi/adapter.ts'
import {findProvider} from '../src/catalog.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
const manifest=findProvider('scraperapi')!
const credentials={apiKey:'fixture-only'}
const roster=Array.from({length:8},(_,i)=>({id:i+1,schedulingEnabled:i%2===0,projectInput:{list:['https://private.test/customer']}}))
function fixture(calls:string[],overrides:Record<string,unknown>={}):typeof fetch{return async(input,init)=>{
 const u=new URL(String(input))
 const path=u.pathname
 const host=path==='/account'?'api.scraperapi.com':path==='/parsers'?'aiparser.scraperapi.com':'datapipeline.scraperapi.com'
 assert.equal(u.protocol,'https:');assert.equal(u.host,host);assert.equal(init?.method,'GET')
 assert.deepEqual([...u.searchParams],[['api_key',credentials.apiKey]]);assert.equal(init?.redirect,'manual')
 assert.equal(init?.body,undefined);calls.push(path)
 const project=/^\/api\/projects\/(\d+)\/jobs$/.exec(path)
 const payload=overrides[path]??(path==='/account'?{requestCount:12,requestLimit:200,creditsLeft:0,concurrentRequests:0}:path==='/parsers'?[]:path==='/api/projects'?roster:project?[{id:jobId,projectId:Number(project[1]),credits:2,resultUrl:'https://private.test'}]:undefined)
 assert.notEqual(payload,undefined)
 return payload instanceof Response?payload.clone():Response.json(payload)
}}
test('ScraperAPI collects every visible project with a bounded roster continuation and isolates incomplete leaves',async()=>{
 const calls:string[]=[],clock=()=>at
 const p=await collectScraperapiPage(manifest,credentials,at,fixture(calls,{'/api/projects/2/jobs':new Response(null,{status:403})}),clock)
 assert.equal(calls.length,9);assert.match(p.nextCursor!,/^sa1:[a-f0-9]{64}:6$/)
 assert.equal(p.observations.find(o=>o.metricId==='scraperapi.projects')?.value,'8');assert.equal(p.observations.find(o=>o.metricId==='scraperapi.parsers')?.value,'0')
 assert.ok(!p.completedResourcePrefixes?.includes('project/2/job/'));assert.ok(p.completedResourcePrefixes?.includes('project/1/job/'))
 assert.equal(p.sources?.find(s=>s.id==='scraperapi-jobs/2')?.error,'unauthorized')
 const p2=await collectScraperapiPage(manifest,credentials,at,fixture(calls),clock,p.nextCursor)
 assert.equal(p2.nextCursor,undefined);assert.equal(calls.length,12);assert.ok(!p2.completedResourcePrefixes?.includes('project/'))
 const all=[...p.observations,...p2.observations]
 assert.equal(all.filter(o=>o.metricId==='scraperapi.job_credits').length,7)
 assert.deepEqual(await mapCostRecords('scraperapi','fixture',all),[])
 assert.ok(!JSON.stringify([p,p2]).includes('private.test'))
 await assert.rejects(collectScraperapiPage(manifest,credentials,at,fixture([],{'/api/projects':roster.slice(1)}),clock,p.nextCursor),{code:'unsupported_cursor'})
 await assert.rejects(collectScraperapiPage(manifest,credentials,at,fixture([],{'/api/projects/7/jobs':new Response(null,{status:429,headers:{'retry-after':'10'}})}),clock,p.nextCursor),{code:'rate_limited'})
 const malformed=await collectScraperapiPage(manifest,credentials,at,fixture([],{'/api/projects':{data:[],next:'more'},'/parsers':new Response('[]',{headers:{'Content-Range':'items 0-0/2'}})}))
 assert.equal(malformed.error,'invalid_response');assert.deepEqual(malformed.completedResourcePrefixes,[])
 assert.equal(malformed.resources,undefined)
 assert.equal(malformed.observations.find(o=>o.metricId==='scraperapi.request_count')?.value,'12')
 const denied=await collectScraperapiPage(manifest,credentials,at,fixture([],{'/account':new Response(null,{status:403}),'/api/projects':[]}))
 assert.equal(denied.error,'unauthorized')
 assert.equal(denied.observations.find(o=>o.metricId==='scraperapi.parsers')?.value,'0')
})
