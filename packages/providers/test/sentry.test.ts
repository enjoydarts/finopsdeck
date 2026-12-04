import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {collectSentryAccountReports,collectSentryResourcePage,listSentryResources} from '../sentry/stats.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const manifest=findProvider('sentry')!,org={organization:'my-org',apiKey:'fixture'}
const at='2026-11-30T12:00:00.000Z',start='2026-11-29T00:00:00.000Z',end='2026-11-30T00:00:00.000Z'
const report=(q:URLSearchParams,n=12)=>({start,end,intervals:[start],groups:[{by:{category:q.get('category'),outcome:'accepted'},
  totals:{[q.get('field')!]:n},series:{[q.get('field')!]:[n]}}]})
const apiRateSource='sentry-api-stats-rate'
const apiRateMetricIds=['sentry.api_stats_request_limit','sentry.api_stats_requests_remaining',
  'sentry.api_stats_concurrent_limit','sentry.api_stats_concurrent_remaining']
const apiRateScope='organization/my-org/accessible-projects'
const rateHeaders={'X-Sentry-Rate-Limit-Limit':'100','X-Sentry-Rate-Limit-Remaining':'0',
  'X-Sentry-Rate-Limit-Reset':'1796040060','X-Sentry-Rate-Limit-ConcurrentLimit':'4',
  'X-Sentry-Rate-Limit-ConcurrentRemaining':'0'}
const apiRatePoints=(page:Awaited<ReturnType<typeof collectSentryAccountReports>>)=>
  page.observations.filter(o=>apiRateMetricIds.includes(o.metricId))

test('Sentry queries visible organization projects independently from inventory; narrow membership is never full organization usage',async()=>{
  const calls:string[]=[]
  const page=await collectSentryAccountReports(manifest,{...org,projectId:'99',apiRegion:'de'},at,{fetcher:async(input,init)=>{
    const url=new URL(String(input));calls.push(url.href)
    assert.equal(url.origin,'https://de.sentry.io');assert.equal(url.searchParams.has('project'),false)
    assert.equal(url.searchParams.get('start'),start);assert.equal(init?.redirect,'manual')
    return Response.json(report(url.searchParams))
  }})
  assert.equal(calls.length,5);assert.equal(page.error,undefined);assert.equal(page.sources?.length,6)
  assert.ok(page.observations.length>0 && page.observations.every(p=>p.resourceId==='organization/my-org/accessible-projects' &&
    p.coverage==='resource' && p.completeness==='unknown' && !p.currency))
})
test('Sentry measures API headroom at receipt of the existing combined event-count response',async()=>{
  const receipt='2026-11-30T12:00:01.000Z',resetAt='2026-11-30T12:01:00.000Z'
  let clock=receipt,calls=0
  const page=await collectSentryAccountReports(manifest,org,at,{receivedAt:()=>clock,fetcher:async input=>{
    const q=new URL(String(input)).searchParams
    calls++
    if(q.get('category')!=='error')return Response.json(report(q),{headers:{...rateHeaders,'X-Sentry-Rate-Limit-Limit':'999'}})
    const body=new ReadableStream<Uint8Array>({pull(controller){
      clock='2026-11-30T12:01:01.000Z'
      controller.enqueue(new TextEncoder().encode(JSON.stringify(report(q))))
      controller.close()
    }},{highWaterMark:0})
    return new Response(body,{headers:{'Content-Type':'application/json',...rateHeaders,'X-Sentry-Rate-Limits':'0:error:organization'}})
  }})
  assert.equal(calls,5)
  assert.equal(page.error,undefined)
  assert.deepEqual(apiRatePoints(page).map(({metricId,kind,unit,value,resourceId,coverage,completeness,observedAt,resetAt,periodStart,periodEnd})=>
    ({metricId,kind,unit,value,resourceId,coverage,completeness,observedAt,resetAt,periodStart,periodEnd})),[
    ['requests','100',resetAt],['requests','0',resetAt],['count','4',undefined],['count','0',undefined]
  ].map(([unit,value,resetAt],index)=>({metricId:apiRateMetricIds[index],kind:'gauge',unit,value,resourceId:apiRateScope,
    coverage:'resource',completeness:'unknown',observedAt:receipt,resetAt,periodStart:undefined,periodEnd:undefined})))
  assert.deepEqual(page.sources?.find(s=>s.id===apiRateSource),{id:apiRateSource,status:'available'})
  assert.deepEqual(page.refreshResourceMetrics?.find(s=>s.metricIds.includes(apiRateMetricIds[0]!)),
    {resourceId:apiRateScope,metricIds:apiRateMetricIds})
})
test('Sentry validates API rate and concurrency headers as independent sets on a valid stats response',async()=>{
  const cases:[
    label:string,headers:Record<string,string>,expected:string[]
  ][]=[
    ['missing',{'X-Sentry-Rate-Limits':'0:error:organization'},[]],
    ['remaining exceeds limit',{...rateHeaders,'X-Sentry-Rate-Limit-Remaining':'101'},apiRateMetricIds.slice(2)],
    ['expired reset',{...rateHeaders,'X-Sentry-Rate-Limit-Reset':'1796040000'},apiRateMetricIds.slice(2)],
    ['unrepresentable reset',{...rateHeaders,'X-Sentry-Rate-Limit-Reset':'253402300800'},apiRateMetricIds.slice(2)],
    ['concurrent remaining missing',{'X-Sentry-Rate-Limit-Limit':'0','X-Sentry-Rate-Limit-Remaining':'0',
      'X-Sentry-Rate-Limit-Reset':'1796040060','X-Sentry-Rate-Limit-ConcurrentLimit':'4'},apiRateMetricIds.slice(0,2)],
  ]
  for(const invalid of ['1.0','+1','-0','1e2','1, 1','9007199254740992']){
    cases.push([invalid,{...rateHeaders,'X-Sentry-Rate-Limit-ConcurrentRemaining':invalid},apiRateMetricIds.slice(0,2)])
  }
  for(const [label,headers,expected] of cases){
    const page=await collectSentryAccountReports(manifest,org,at,{fetcher:async input=>{
      const q=new URL(String(input)).searchParams
      return Response.json({...report(q),groups:[]},{headers:q.get('category')==='error'?headers:rateHeaders})
    }})
    assert.equal(page.error,undefined,label)
    assert.deepEqual(apiRatePoints(page).map(p=>p.metricId),expected,label)
    assert.equal(page.sources?.find(s=>s.id===apiRateSource)?.status,expected.length?'available':'no_data',label)
    assert.deepEqual(page.refreshResourceMetrics?.find(s=>s.metricIds.includes(apiRateMetricIds[0]!))?.metricIds,apiRateMetricIds,label)
  }
})
test('Sentry preserves prior API rate measurements on failure and excludes them from backfill and project reports',async()=>{
  for(const mode of ['bad-body','partial-response','throttled','backfill','project']){
    const fetcher:typeof fetch=async input=>{
      const q=new URL(String(input)).searchParams,b=report(q)
      if(q.get('category')==='error'){
        if(mode==='bad-body')return Response.json({...b,incomplete:true},{headers:rateHeaders})
        if(mode==='partial-response')return Response.json(b,{status:206,headers:rateHeaders})
        if(mode==='throttled')return new Response(null,{status:429,headers:rateHeaders})
      }
      return Response.json(b,{headers:rateHeaders})
    }
    const page=mode==='project'?await collectSentryResourcePage(manifest,org,['project/7'],at,{fetcher}):
      await collectSentryAccountReports(manifest,org,at,{fetcher,...(mode==='backfill'?{date:'2026-11-29'}:{})})
    assert.equal(page.error,['bad-body','partial-response'].includes(mode)?'invalid_response':
      mode==='throttled'?'rate_limited':undefined,mode)
    assert.deepEqual(apiRatePoints(page),[],mode)
    assert.ok(!page.sources?.some(s=>s.id===apiRateSource),mode)
    assert.ok(!page.refreshResourceMetrics?.some(s=>s.metricIds.some(id=>apiRateMetricIds.includes(id))),mode)
  }
})
test('Sentry validates amount, dimensions and contradictory bodies independently for each query, preserving other sources',async()=>{
  for(const anomaly of ['wrong-total','string','unknown-outcome','other-project','isIncomplete','partial-header','duplicate-key']){
    const p=await collectSentryResourcePage(manifest,org,['project/7'],at,{fetcher:async input=>{
      const q=new URL(String(input)).searchParams,body=report(q)
      if(q.get('category')!=='attachment'||q.get('field')!=='sum(quantity)')return Response.json(body)
      const group=body.groups[0]!,field=q.get('field')!
      if(anomaly==='wrong-total')group.totals[field]=30
      if(anomaly==='string')return Response.json({...body,groups:[{...group,series:{[field]:['12']}}]})
      if(anomaly==='unknown-outcome')group.by.outcome='unexpected'
      if(anomaly==='other-project')return Response.json({...body,groups:[{...group,by:{...group.by,project:999}}]})
      if(anomaly==='isIncomplete')return Response.json({...body,isIncomplete:true})
      if(anomaly==='partial-header')return Response.json(body,{headers:{'Content-Range':'items 0-1/20'}})
      if(anomaly==='duplicate-key')return new Response(JSON.stringify(body).replace('"outcome":"accepted"','"outcome":"filtered","outcome":"accepted"'),{headers:{'Content-Type':'application/json'}})
      return Response.json(body)
    }})
    assert.equal(p.sources?.find(s=>s.id==='project/7/sentry-attachment-bytes')?.error,'invalid_response',anomaly)
    assert.ok(!p.refreshResourceMetrics?.some(s=>s.metricIds.includes('sentry.accepted_attachment_bytes')))
    assert.ok(p.observations.some(o=>o.metricId==='sentry.accepted_attachments'))
  }
})
test('Sentry refuses ambiguous link termination, incomplete membership and unapproved requests',async()=>{
  for(const header of [null,'<https://other.invalid/?cursor=1:0:0>; rel="next"; results="false"',
    '<https://sentry.io/api/0/organizations/my-org/projects/?cursor=1:0:1>; rel="next"; results="false"',
    '<https://sentry.io/api/0/organizations/my-org/projects/?cursor=2:0:0>; rel="previous"; results="false", <https://sentry.io/api/0/organizations/my-org/projects/?cursor=1:0:0>; rel="next"; results="false"',
    '<https://sentry.io/api/0/organizations/my-org/projects/?cursor=1:0:0>; rel="next"; results="false"; results="true"']){
    await assert.rejects(listSentryResources(manifest,org,at,async()=>Response.json([],{headers:header?{Link:header}:{}})),{code:'invalid_response'})
  }
  await assert.rejects(listSentryResources(manifest,org,at,async()=>assert.fail('backwards cursor sent'),'1:0:1'),{code:'unsupported_cursor'})
  assert.throws(()=>createProviderHttp(manifest,{path:'/api/0/organizations/{organization}/members/',auth:'bearer'},org,async()=>assert.fail()),{code:'invalid_manifest'})
})
test('Sentry keeps exact retry timing and an unambiguous successful empty scope without manufacturing usage',async()=>{
  const reset='1912291234'
  const page=await collectSentryAccountReports(manifest,org,at,{fetcher:async input=>{
    const q=new URL(String(input)).searchParams
    return q.get('field')==='sum(times_seen)' ? new Response(null,{status:429,headers:{'X-Sentry-Rate-Limit-Reset':reset}})
      : Response.json({...report(q),groups:[]})
  }})
  assert.equal(page.error,'rate_limited');assert.equal(page.retryAt,Number(reset)*1000)
  assert.ok(!page.observations.length);assert.ok(page.sources?.some(s=>s.status==='no_data'))
  assert.ok(!page.refreshResourceMetrics?.some(s=>s.metricIds.includes('sentry.accepted_attachments')))
})
test('Sentry parses exact UTC day boundaries including nanoseconds, rejecting submillisecond drift',async()=>{
  for(const position of ['start','end','first','last','aligned']){
    const p=await collectSentryResourcePage(manifest,org,['project/7'],at,{fetcher:async input=>{
      const q=new URL(String(input)).searchParams,exact=(s:string,shift:boolean)=>s.replace('.000Z',shift?'.000000001Z':'.000000000Z')
      const b=report(q),field=q.get('field')!
      return Response.json({...b,start:exact(start,position==='start'),end:exact(end,position==='end'),
        intervals:[exact(start,position==='first'),exact(end,position==='last')],groups:[{...b.groups[0],series:{[field]:[12,0]}}]})
    }})
    if(position==='aligned')assert.equal(p.observations.length,5)
    else {assert.equal(p.error,'invalid_response',position);assert.equal(p.observations.length,0)}
  }
})
test('Sentry processes two scope jobs in three bounded waves while preserving source order',async()=>{
  let active=0,maximum=0,perScopeMaximum=0
  const counts=new Map<string,number>()
  const p=await collectSentryResourcePage(manifest,org,['project/7','project/8'],at,{fetcher:async input=>{
    const q=new URL(String(input)).searchParams,id=q.get('project')!
    active++;maximum=Math.max(maximum,active);counts.set(id,(counts.get(id)??0)+1)
    perScopeMaximum=Math.max(perScopeMaximum,counts.get(id)!)
    await new Promise(resolve=>setTimeout(resolve,q.get('field')==='sum(times_seen)'?0:2))
    active--;counts.set(id,counts.get(id)!-1)
    return Response.json(report(q))
  }})
  assert.equal(maximum,4);assert.equal(perScopeMaximum,2)
  assert.deepEqual(p.sources?.map(s=>s.id),['project/7','project/8'].flatMap(id=>['sentry-attachment-bytes','sentry-attachment-count','sentry-event-count',
    'sentry-profile-duration','sentry-profile-duration-ui'].map(s=>id+'/'+s)))
})
