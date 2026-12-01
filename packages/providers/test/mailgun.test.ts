import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {collectProviderHistory, collectProviderPage, findProvider, providerHistoryFloor} from '../src/index.ts'
import {mapProviderQuotaWindows} from '../src/quota-mapping.ts'

const now = '2026-11-30T12:00:00.000Z'
const date = '2026-11-20'
const credentials = {apiKey:'synthetic-account',australiaApiKey:'synthetic-au'}

const report = (init:RequestInit|undefined, extras:Record<string,unknown>={}) => {
  const {start,end,resolution,dimensions} = JSON.parse(String(init?.body))
  return {start,end,resolution,dimensions,pagination:{skip:0,limit:1,total:0},items:[],aggregates:{metrics:{}},...extras}
}

test('Mailgun includes both shared-key regions and uses the Australian key only for the AU Send scope',async()=>{
  const requests = new Map<string,number>()
  const page=await collectProviderPage('mailgun',credentials,now,undefined,async (input,init)=>{
    const url=new URL(String(input))
    const au=url.hostname==='api.au.mailgun.net'
    assert.equal(new Headers(init?.headers).get('authorization'),
      'Basic '+btoa('api:'+(au?credentials.australiaApiKey:credentials.apiKey)))
    assert.equal(init?.redirect,'manual')
    requests.set(url.hostname,(requests.get(url.hostname)??0)+1)
    if(url.pathname==='/v5/accounts/subaccounts') {
      assert.equal(url.hostname,'api.mailgun.net')
      assert.equal(url.searchParams.get('limit'),'1')
      return Response.json({total:4,subaccounts:[{id:'fixture',name:'fixture'}]})
    }
    if(url.pathname==='/v5/accounts/limit/custom/monthly') {
      assert.equal(init?.method,'GET')
      return url.hostname==='api.eu.mailgun.net' ? new Response(null,{status:404}) :
        Response.json({period:'1m',limit:10,current:au?12:0})
    }
    assert.equal(init?.method,'POST')
    const request=JSON.parse(String(init?.body))
    assert.ok(request.metrics.length<=10 && request.include_subaccounts && request.include_aggregates)
    assert.equal(Date.parse(request.start),Date.parse('2026-11-29T00:00:00Z'))
    assert.equal(Date.parse(request.end),Date.parse('2026-11-29T23:59:59Z'))
    assert.ok(!au || url.pathname==='/v1/analytics/metrics')
    const values=Object.fromEntries(request.metrics.map((metric:string)=>[metric,metric==='processed_count'?3:0]))
    return Response.json(report(init,{aggregates:{metrics:values}}))
  })
  assert.deepEqual([...requests.keys()].sort(),['api.au.mailgun.net','api.eu.mailgun.net','api.mailgun.net'])
  assert.deepEqual(page.observations.filter(x=>x.metricId==='mailgun.monthly_custom_remaining').map(x=>[x.resourceId,x.value]),[
    ['region/us','10'],['region/au','0']])
  assert.ok(page.observations.some(x=>x.resourceId==='region/eu'&&x.metricId==='mailgun.daily_billable_processed'&&x.value==='3'))
  assert.ok(page.observations.some(x=>x.metricId==='mailgun.subaccount_count'&&x.value==='4'))
  assert.ok(page.observations.every(x=>!x.currency && x.kind!=='cost'))
  assert.ok(page.sources?.some(x=>x.id==='mailgun-eu-custom-cap'&&x.status==='no_data'))
  assert.deepEqual(page.refreshResourceMetrics?.map(x=>x.resourceId),['region/eu'])
  assert.deepEqual(mapProviderQuotaWindows('mailgun','mock-connection',page.observations)
    .map(q=>[q.scopeId,q.used,q.limit,q.kind,q.windowCadence,q.windowStart,q.timezone]),[
    ['region/us','0','10','hard_limit','month',null,null],
    ['region/au','12','10','hard_limit','month',null,null]])
})

test('Mailgun rejects error envelopes and conflicting totals and reads reset milliseconds from a 429',async()=>{
  const reset=Date.parse(now)+60_000
  for(const invalid of [
    {error:'unavailable',partial:true,aggregates:{metrics:{processed_count:0}}},
    {pagination:{skip:0,limit:1,total:1},items:[{dimensions:[{dimension:'time',value:date}],metrics:{processed_count:2}}],
      aggregates:{metrics:{processed_count:8}}}
  ]) {
    await assert.rejects(collectProviderHistory('mailgun',{apiKey:credentials.apiKey},date,now,async(_input,init)=>
      Response.json(report(init,invalid))),{code:'invalid_response'})
  }
  await assert.rejects(collectProviderHistory('mailgun',{apiKey:credentials.apiKey},date,now,async()=>
    new Response(null,{status:429,headers:{'X-RateLimit-Reset':String(reset)}})),{code:'rate_limited',retryAt:reset})
})

test('Mailgun stores a zero but skips missing events and rejects unexpected fallback slice and partial pagination',async()=>{
  const page=await collectProviderHistory('mailgun',{apiKey:credentials.apiKey},date,now,async(input,init)=>{
    const url=new URL(String(input))
    assert.notEqual(url.hostname,'api.au.mailgun.net')
    assert.match(url.pathname,/^\/v1\/analytics\/(?:usage\/)?metrics$/)
    const {start,metrics}=JSON.parse(String(init?.body))
    assert.equal(Date.parse(start),Date.parse(date+'T00:00:00Z'))
    if(!metrics.includes('processed_count')) return Response.json(report(init))
    const values={processed_count:0}
    if(url.hostname==='api.eu.mailgun.net') return Response.json(report(init,{pagination:{skip:1,limit:1,total:3},
      items:[{dimensions:[{dimension:'time',value:date}],metrics:values}]}))
    return Response.json(report(init,{pagination:{skip:0,limit:1,total:1},
      items:[{dimensions:[{dimension:'time',value:date}],metrics:values}]}))
  })
  assert.equal(page.error,'invalid_response')
  assert.deepEqual(page.observations.map(x=>[x.resourceId,x.metricId,x.value,x.periodStart]),[
    ['region/us','mailgun.daily_billable_processed','0',date+'T00:00:00.000Z']])
  assert.equal(providerHistoryFloor('mailgun',Date.parse(now)),'2025-12-01')
  await assert.rejects(collectProviderHistory('mailgun',{apiKey:credentials.apiKey},date,now,async(_input,init)=>
    Response.json(report(init,{pagination:{skip:0,limit:1,total:1},items:[{
      dimensions:[{dimension:'time',value:'2026-11-19'}],metrics:{processed_count:0}}]}))),{code:'invalid_response'})
})

test('Mailgun SDK rejects writes, arbitrary paths and an Australian origin without the dedicated key',()=>{
  const manifest=findProvider('mailgun')!
  const fetcher:typeof fetch=async()=>assert.fail('unexpected request')
  const path='/v5/accounts/limit/custom/monthly'
  for(const read of [
    {path:'/v5/accounts',auth:'mailgun',json:()=>({name:'fixture'})},
    {path,auth:'mailgun',emptyPost:true},
    {path,auth:'mailgun',origin:'https://api.au.mailgun.net'},
    {path:'/v1/analytics/metrics',auth:'mailgun',json:()=>({include_subaccounts:false})},
    {path:path+'?scope=other',auth:'mailgun'}
  ] as const) assert.throws(()=>createProviderHttp(manifest,read,{apiKey:credentials.apiKey},fetcher,undefined,now),{code:'invalid_manifest'})
})
