import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'

const date = '2026-10-15'
const asOf = '2026-11-30T12:00:00Z'
const start = Date.parse(date+'T00:00:00Z')/1000
const credentials = {apiKey:'fixture'}
const mailjetKey = {...credentials,keyId:'public'}

test('Brevo day history retains the reported calendar date and checks it before saving any counts',async()=>{
  let reads = 0
  const page = await collectProviderHistory('brevo',credentials,date,asOf,async(input,init)=>{
    reads++
    const url = new URL(String(input))
    assert.equal(url.pathname,'/v3/smtp/statistics/reports')
    assert.equal(url.searchParams.get('startDate'),date)
    assert.equal(url.searchParams.get('endDate'),date)
    assert.equal(new Headers(init?.headers).get('api-key'),'fixture')
    return Response.json({reports:[{date,requests:12,delivered:10,hardBounces:0}]})
  })
  assert.equal(reads,1)
  assert.deepEqual(page.observations.map(p=>[p.resourceId,p.value,p.reportedDate,p.periodStart]),
    [['event/requests','12',date,undefined],['event/delivered','10',date,undefined],['event/hardBounces','0',date,undefined]])
  await assert.rejects(collectProviderHistory('brevo',credentials,date,asOf,async()=>Response.json({reports:[
    {date:'2026-10-16',requests:12}]})),{code:'invalid_response'})
})

test('Mailjet imports only the requested UTC event timeslice, accepting the documented envelope',async()=>{
  let reads = 0
  const page = await collectProviderHistory('mailjet',mailjetKey,date,asOf,async(input,init)=>{
    reads++
    const url = new URL(String(input))
    assert.equal(url.pathname,'/v3/REST/statcounters')
    assert.equal(url.searchParams.get('CounterTiming'),'Event')
    assert.equal(url.searchParams.get('FromTS'),String(start))
    assert.equal(url.searchParams.get('ToTS'),String(start+86399))
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('public:fixture'))
    return Response.json({StatCounters:{Count:1,Data:[{APIKeyID:'345',Timeslice:String(start),MessageSentCount:12,MessageQueuedCount:'0'}]},Total:1})
  })
  assert.equal(reads,1)
  assert.deepEqual(page.observations.map(p=>[p.resourceId,p.value,p.periodStart,p.periodEnd]),[
    ['event/MessageQueuedCount','0',date+'T00:00:00.000Z','2026-10-16T00:00:00.000Z'],
    ['event/MessageSentCount','12',date+'T00:00:00.000Z','2026-10-16T00:00:00.000Z']])
  for (const body of [{Count:1,Total:1,Data:[{APIKeyID:345,Timeslice:start-86400,MessageSentCount:12}]},
    {Count:1,Total:2,Data:[{APIKeyID:345,Timeslice:start,MessageSentCount:12}]}]) {
    await assert.rejects(collectProviderHistory('mailjet',mailjetKey,date,asOf,async()=>Response.json(body)),{code:'invalid_response'})
  }
})

test('Brevo and Mailjet daily history reads are excluded from ordinary quota and lifetime collection',async()=>{
  for (const [id,key,calls] of [['brevo',credentials,2],['mailjet',mailjetKey,1]] as const) {
    const visited:string[] = []
    await collectProviderPage(id,key,asOf,undefined,async(input)=>{
      const url = new URL(String(input))
      visited.push(url.pathname)
      if (url.pathname==='/v3/account') return Response.json({plan:[{type:'free',credits:100,creditsType:'sendLimit'}]})
      if (id==='brevo') return Response.json({range:'2026-11-30|2026-11-30',requests:1,delivered:1})
      assert.equal(url.searchParams.get('CounterResolution'),'Lifetime')
      return Response.json({Count:1,Total:1,Data:[{APIKeyID:345,Timeslice:'',MessageSentCount:1}]})
    })
    assert.equal(visited.length,calls)
    assert.ok(!visited.includes('/v3/smtp/statistics/reports'))
  }
})
