import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'

const credentials = {apiKey:'fixture'}
const asOf = '2026-11-30T12:00:00.000Z'
const date = '2026-11-20'
const start = Date.parse(date+'T00:00:00Z')/1000
const end = start+86399

test('MailerSend combines both email directions for approved plan headroom and distinguishes unlimited from a finite zero cap',async () => {
  const account = {status:'approved',emails:{sent:9,received:7,limit:20},resources:{
    domains:{used:2,limit:5},users:{used:2,limit:-1},free_accountant_seat:{used:0,limit:0}},
    rate_limits:{general:60,email:120},addons:{sms:{sent:3,received:2,limit:4},whatsapp:null,dedicated_ips:0},data_retention_days:7}
  const result = await collectProviderPage('mailersend',credentials,asOf,undefined,async(url) => {
    if (new URL(String(url)).pathname==='/v1/account') return Response.json({data:account})
    return new Response(null,{status:403})
  })
  const find = (metric:string,resource:string) => result.observations.find(p=>p.metricId==='mailersend.'+metric && p.resourceId===resource)
  assert.equal(find('cycle_remaining','channel/email')?.value,'4')
  assert.equal(find('cycle_remaining','channel/sms')?.value,'0')
  assert.equal(find('resource_limit','resource/users')?.quotaLimitKind,'unlimited')
  assert.equal(find('resource_remaining','resource/domains')?.value,'3')
  assert.equal(find('resource_limit','resource/free_accountant_seat')?.value,'0')
  assert.equal(find('purchased_addon','addon/dedicated_ips')?.value,'0')
  assert.equal(find('cycle_sent','channel/email')?.periodStart,undefined)
  assert.equal(find('api_rate_limit_per_minute','rate/email')?.value,'120')
})

test('MailerSend pending account lifetime sends are kept separate from current cycle use',async () => {
  const result = await collectProviderPage('mailersend',credentials,asOf,undefined,async(url) =>
    new URL(String(url)).pathname==='/v1/account' ? Response.json({data:{status:'pending',emails:{sent:9,received:0,limit:10}}}) : new Response(null,{status:403}))
  assert.equal(result.observations.find(p=>p.metricId==='mailersend.lifetime_emails_sent')?.value,'9')
  assert.equal(result.observations.some(p=>p.metricId==='mailersend.cycle_remaining' || p.metricId==='mailersend.cycle_sent'),false)
})

test('MailerSend daily history requests the inclusive UTC day and never invents missing event counts',async () => {
  let reads = 0
  const page = await collectProviderHistory('mailersend',credentials,date,asOf,async (input,init) => {
    const url = new URL(String(input))
    if(new URL(String(input)).pathname==='/v1/domains')return new Response(null,{status:403})
    reads++
    assert.equal(init?.method,'GET')
    assert.equal(url.pathname,'/v1/analytics/date')
    assert.equal(Date.parse(url.searchParams.get('date_from')!)/1000,start)
    assert.equal(Date.parse(url.searchParams.get('date_to')!)/1000,end)
    assert.ok(url.searchParams.getAll('event[]').includes('sent'))
    return Response.json({data:{date_from:String(start),date_to:String(end),group_by:'days',stats:[{date:String(start),...Object.fromEntries(url.searchParams.getAll('event[]').map(k=>[k,k==='sent'?37:0]))}]}})
  })
  assert.equal(reads,1)
  assert.equal(page.observations.length,15)
  assert.deepEqual(page.observations.filter(p=>['event/sent','event/suppressed'].includes(p.resourceId)).map(p=>[p.resourceId,p.value,p.periodStart]),[
    ['event/sent','37',date+'T00:00:00.000Z'],['event/suppressed','0',date+'T00:00:00.000Z']])
  await assert.rejects(collectProviderHistory('mailersend',credentials,date,asOf,async()=>Response.json({data:{
    date_from:start,date_to:end,group_by:'days',stats:[{date:start-86400,sent:37}]}})),{code:'invalid_response'})
})

test('Mailgun historic counts keep billable processed mail separate from product and delivery metrics',async () => {
  const seen = new Map<string,string[]>()
  const result = await collectProviderHistory('mailgun',credentials,date,asOf,async(input,init)=>{
    assert.equal(init?.method,'POST')
    const request = JSON.parse(String(init?.body))
    assert.ok(request.metrics.length<=10)
    assert.equal(Date.parse(request.start)/1000,start)
    assert.equal(Date.parse(request.end)/1000,end)
    assert.equal(request.include_subaccounts,true)
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('api:fixture'))
    const hostname=new URL(String(input)).hostname
    seen.set(hostname,[...(seen.get(hostname)??[]),...request.metrics])
    const values = Object.fromEntries(request.metrics.map((k:string)=>[k,k==='processed_count' ? 120 : 0]))
    return Response.json({start:request.start,end:request.end,resolution:'day',items:[],aggregates:{metrics:values}})
  })
  assert.deepEqual([...seen.keys()].sort(),['api.eu.mailgun.net','api.mailgun.net'])
  assert.ok([...seen.values()].every(fields=>fields.length===53&&new Set(fields).size===fields.length))
  assert.equal(result.observations.length,106)
  assert.equal(result.observations.find(p=>p.metricId==='mailgun.daily_billable_processed')?.value,'120')
  assert.ok(result.observations.every(p=>p.periodStart===date+'T00:00:00.000Z' && p.currency===undefined))
  assert.ok(result.observations.some(p=>p.resourceId==='region/eu/usage/email_validation_count' && p.value==='0'))
  await assert.rejects(collectProviderHistory('mailgun',credentials,date,asOf,async(_,init)=>{
    const {start,end} = JSON.parse(String(init?.body))
    return Response.json({start,end,resolution:'day',pagination:{skip:0,total:2},items:[{metrics:{processed_count:2}}]})
  }),{code:'invalid_response'})
})
