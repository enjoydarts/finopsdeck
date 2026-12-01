import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'

const date = '2026-10-15'
const asOf = '2026-11-30T12:00:00Z'
const start = Date.parse(date+'T00:00:00Z')/1000
const credentials = {apiKey:'fixture'}
const mailjetKey = {...credentials,keyId:'public'}

test('Brevo day history retains the reported calendar date and checks it before saving any counts',async()=>{
  const routes:string[] = []
  const page = await collectProviderHistory('brevo',credentials,date,asOf,async(input,init)=>{
    const url = new URL(String(input))
    routes.push(url.pathname+url.search)
    assert.equal(url.origin,'https://api.brevo.com')
    assert.equal(new Headers(init?.headers).get('api-key'),'fixture')
    return Response.json({reports:[url.pathname==='/v3/smtp/statistics/reports'
      ? {date,requests:12,delivered:10,hardBounces:0} : {date,replied:3}]})
  })
  assert.deepEqual(routes.sort(),[
    '/v3/smtp/statistics/reports?limit=2&startDate='+date+'&endDate='+date,
    '/v3/transactionalSMS/statistics/reports?startDate='+date+'&endDate='+date])
  assert.deepEqual(page.observations.map(p=>[p.resourceId,p.value,p.reportedDate,p.periodStart,p.periodEnd]),
    [['event/requests','12',date,undefined,undefined],['event/delivered','10',date,undefined,undefined],
      ['event/hardBounces','0',date,undefined,undefined],['sms-event/replied','3',date,undefined,undefined]])
  await assert.rejects(collectProviderHistory('brevo',credentials,date,asOf,async()=>Response.json({reports:[
    {date:'2026-10-16',requests:12}]})),{code:'invalid_response'})
})

test('Mailjet imports only the requested UTC event timeslice, accepting the documented envelope',async()=>{
  let reads = 0
  const page = await collectProviderHistory('mailjet',mailjetKey,date,asOf,async(input,init)=>{
    reads++
    const url = new URL(String(input))
    assert.equal(url.pathname,'/v3/REST/statcounters')
    assert.ok(['Event','Message'].includes(url.searchParams.get('CounterTiming')!))
    assert.equal(url.searchParams.get('FromTS'),String(start))
    assert.equal(url.searchParams.get('ToTS'),String(start+86400))
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('public:fixture'))
    return Response.json({StatCounters:{Count:1,Data:[{APIKeyID:'345',Timeslice:String(start),MessageSentCount:12,MessageQueuedCount:'0'}]},Total:1})
  })
  assert.equal(reads,2)
  assert.deepEqual(page.observations.map(p=>[p.resourceId,p.value,p.periodStart,p.periodEnd]),[
    ...['event','message'].flatMap(timing=>[['MessageSentCount','12'],['MessageQueuedCount','0']].map(([field,value])=>
      ['api-key/345/'+timing+'/'+field,value,date+'T00:00:00.000Z','2026-10-16T00:00:00.000Z']))
  ])
  for (const body of [{Count:1,Total:1,Data:[{APIKeyID:345,Timeslice:start-86400,MessageSentCount:12}]},
    {Count:1,Total:2,Data:[{APIKeyID:345,Timeslice:start,MessageSentCount:12}]}]) {
    await assert.rejects(collectProviderHistory('mailjet',mailjetKey,date,asOf,async()=>Response.json(body)),{code:'invalid_response'})
  }
})

test('Brevo snapshots collect current quotas and the last fully closed native date for both channels',async()=>{
  const visited:string[] = []
  const closedDate='2026-11-29'
  const page=await collectProviderPage('brevo',credentials,asOf,undefined,async(input)=>{
    const url = new URL(String(input))
    visited.push(url.pathname+url.search)
    if(url.pathname==='/v3/account')return Response.json({enterprise:false,plan:[{type:'free',credits:100,creditsType:'sendLimit'}]})
    if(url.pathname==='/v3/smtp/statistics/aggregatedReport')return Response.json({range:'2026-11-30|2026-11-30',requests:1,delivered:1})
    return Response.json({reports:[{date:closedDate,delivered:0}]})
  })
  assert.deepEqual(visited.sort(),['/v3/account','/v3/smtp/statistics/aggregatedReport?days=1',
    '/v3/smtp/statistics/reports?limit=2&startDate='+closedDate+'&endDate='+closedDate,
    '/v3/transactionalSMS/statistics/reports?startDate='+closedDate+'&endDate='+closedDate])
  assert.equal(page.error,undefined)
  assert.equal(page.observations.find(p=>p.metricId==='brevo.account_plan_credits')?.value,'100')
  assert.deepEqual(page.observations.filter(p=>p.metricId.startsWith('brevo.daily_')).map(p=>[p.resourceId,p.value,p.reportedDate]),
    [['event/delivered','0',closedDate],['sms-event/delivered','0',closedDate]])
})
