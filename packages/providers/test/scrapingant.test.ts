import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {collectProviderHistory,findProvider} from '../src/index.ts'
import {scrapingAntUsage} from '../scrapingant/data.ts'
import {collectScrapingAntPage} from '../scrapingant/adapter.ts'

const now='2026-11-24T12:00:00.000Z'
const period={plan_name:'Business Pro',start_date:'2026-11-01T09:00:00',end_date:'2026-12-01T09:00:00',plan_total_credits:100000,remained_credits:96740}
const raw=(v:unknown)=>parseLosslessJson(JSON.stringify(v))

test('ScrapingAnt meters the active subscription with exact integers and never invents a zone for local timestamps',()=>{
 const rows=scrapingAntUsage(raw(period),now)
 assert.deepEqual(rows.map(([key,value])=>[key,value]),[['remaining_credits','96740'],['credit_limit','100000'],['credits_used','3260'],['plan_tier','1'],['subscription_period','1']])
 assert.equal(rows[3]?.[2]?.resourceId,'plan/business-pro')
 assert.equal(rows[4]?.[2]?.resourceId,'subscription-period/2026-11-01/2026-12-01')
 assert.ok(rows.every(r=>r[2]?.periodStart===undefined&&r[2]?.resetAt===undefined&&r[2]?.currency===undefined))
 const large=parseLosslessJson(JSON.stringify(period).replace('100000','90071992547409935').replace('96740','90071992547409933'))
 assert.equal(scrapingAntUsage(large,now)[2]?.[1],'2')
 const zero=scrapingAntUsage(raw({...period,plan_name:'private custom contract',plan_total_credits:0,remained_credits:0}),now)
 assert.deepEqual(zero.map(([,v])=>v),['0','0','0','1'])
})

test('ScrapingAnt accepts verifiable active bounds and rejects missing, ambiguous or contradictory responses',()=>{
 const zoned={...period,start_date:period.start_date+'+09:00',end_date:period.end_date+'+09:00'}
 const rows=scrapingAntUsage(raw(zoned),now)
 for(const [, ,meta] of rows.slice(0,3)){
  assert.equal(meta?.periodStart,'2026-11-01T00:00:00.000Z')
  assert.equal(meta?.periodEnd,'2026-12-01T00:00:00.000Z')
  assert.equal(meta?.resetAt,meta?.periodEnd)
 }
 for(const bad of [{...period,remained_credits:100001},{...period,remained_credits:'4'},{...period,remained_credits:null},
  {...period,remained_credits:-1},{...period,plan_total_credits:0.5},{...period,plan_name:undefined},
  {...period,start_date:'2026-11-31T09:00:00'},{...period,start_date:period.end_date},{...period,start_date:zoned.start_date},
  {...zoned,end_date:now},{...zoned,start_date:'2026-11-01T00:00:00.1234567890Z'},
  {...period,detail:'invalid token'},{...period,next:'cursor'},{...period,has_more:true}]){
  assert.throws(()=>scrapingAntUsage(raw(bad),now),{code:'invalid_response'})
 }
})

test('ScrapingAnt preserves fractional subscription boundaries without rounding a quota window',()=>{
 for(const zone of ['','Z']){
  const high={...period,start_date:'2026-11-01T00:00:00.123456789'+zone,end_date:'2026-12-01T00:00:00.654321'+zone}
  const rows=scrapingAntUsage(raw(high),now)
  assert.equal(rows[2]?.[1],'3260')
  assert.equal(rows.at(-1)?.[2]?.resourceId,'subscription-period/2026-11-01/2026-12-01')
  assert.ok(rows.every(r=>r[2]?.periodStart===undefined&&r[2]?.periodEnd===undefined&&r[2]?.resetAt===undefined))
 }
 const narrow={...period,start_date:'2026-11-24T12:00:00.000000100Z',end_date:'2026-11-24T12:00:00.000000900Z'}
 assert.throws(()=>scrapingAntUsage(raw(narrow),now),{code:'invalid_response'})
 assert.ok(scrapingAntUsage(raw(narrow),narrow.start_date).length)
 assert.throws(()=>scrapingAntUsage(raw(narrow),narrow.end_date),{code:'invalid_response'})
 const exact=scrapingAntUsage(raw({...period,start_date:'2026-11-01T00:00:00.123000000Z',end_date:'2026-12-01T00:00:00.456000Z'}),now)
 assert.equal(exact[1]?.[2]?.periodStart,'2026-11-01T00:00:00.123Z')
})

test('ScrapingAnt fixed account report preserves the receipt timestamp and authoritative plan changes',async()=>{
 const key={apiKey:'fixture-ant-key'},manifest=findProvider('scrapingant')!,received='2026-11-24T12:00:02.000Z'
 let calls=0
 const page=await collectScrapingAntPage(manifest,key,now,async(input,init)=>{
  const url=new URL(String(input))
  ++calls
  assert.equal(url.origin,'https://api.scrapingant.com')
  assert.equal(url.pathname,'/v2/usage')
  assert.deepEqual([...url.searchParams],[['x-api-key',key.apiKey]])
  assert.equal(init?.method,'GET')
  assert.equal(init?.redirect,'manual')
  return Response.json(period)
 },()=>received)
 assert.equal(calls,1)
 assert.deepEqual(page.sources,[{id:'scrapingant-subscription',status:'available'}])
 assert.ok(page.observations.every(p=>p.observedAt===received&&p.source==='api'&&p.currency===undefined))
 assert.ok(page.refreshResourceMetrics?.some(r=>r.resourceId==='plan'&&r.descendants&&r.metricIds.includes('scrapingant.plan_tier')))
 assert.doesNotMatch(JSON.stringify(page),/fixture-ant-key/)
 await assert.rejects(collectScrapingAntPage(manifest,key,now,async()=>Response.json({...period,success:false})),{code:'invalid_response'})
 await assert.rejects(collectScrapingAntPage(manifest,key,now,async()=>new Response(null,{status:429,headers:{'retry-after':'30'}})),{code:'rate_limited'})
})

test('ScrapingAnt validates the request clock before using the account key',async()=>{
 let sent=false
 await assert.rejects(collectScrapingAntPage(findProvider('scrapingant')!,{apiKey:'fixture-ant-key'},'invalid',
  async()=>{sent=true;return Response.json(period)},()=>now),{code:'invalid_timestamp'})
 assert.equal(sent,false)
})

test('ScrapingAnt has no dated subscription endpoint to backfill',async()=>{
 const calls:string[]=[]
 const result=await collectProviderHistory('scrapingant',{apiKey:'fixture-ant-key'},'2026-11-15',now,async url=>{
  calls.push(String(url))
  return Response.json(period)
 })
 assert.deepEqual(result.observations,[])
 assert.equal(calls.length,0)
})
