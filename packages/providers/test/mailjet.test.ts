import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory,collectProviderPage,findPlugin} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const key={keyId:'fixture-public',apiKey:'fixture-private'}
const now='2026-10-16T02:00:00.000Z'
const day='2026-10-15'
const start=Date.parse(day+'T00:00:00Z')/1000
const aggregate=(row:Record<string,unknown>)=>({Count:1,Total:1,Data:[row]})
const stats={APIKeyID:'9007199254740993',MessageSentCount:4,MessageHardBouncedCount:0,Total:8,EventClickedCount:3,EventClickDelay:17}
const fetchMailjet:typeof fetch=async(input,init)=>{
  const url=new URL(String(input))
  assert.equal(url.origin,'https://api.us.mailjet.com')
  assert.equal(init?.method,'GET')
  assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa(key.keyId+':'+key.apiKey))
  if(url.pathname.endsWith('/statcounters')){
    assert.equal(url.searchParams.get('Limit'),'2')
    if(url.searchParams.get('CounterResolution')==='Lifetime')return Response.json(aggregate({...stats,Timeslice:''}))
    assert.equal(url.searchParams.get('FromTS'),String(start))
    assert.equal(url.searchParams.get('ToTS'),String(start+86400))
    const byEvent=url.searchParams.get('CounterTiming')==='Event'
    return Response.json(aggregate({...stats,Timeslice:byEvent?day+'T00:00:00Z':String(start),MessageSentCount:byEvent?5:3}))
  }
  assert.equal(url.search,'?countOnly=1')
  return Response.json({Count:0,Data:[],Total:url.pathname.endsWith('/contact')?21:0})
}
test('Mailjet regional snapshot isolates six authenticated key sources and gives all aggregates their native dimensions',async()=>{
  const page=await collectProviderPage('mailjet',{...key,apiRegion:'us'},now,undefined,fetchMailjet)
  assert.equal(page.error,undefined)
  assert.equal(page.sources?.length,6)
  const find=(id:string,resource:string)=>page.observations.find(p=>p.metricId==='mailjet.'+id&&p.resourceId===resource)
  const at='api-key/9007199254740993'
  assert.equal(find('lifetime_messages_processed',at)?.value,'8')
  assert.equal(find('lifetime_messages_hard_bounced',at)?.value,'0')
  assert.equal(find('contacts_count','authenticated-key')?.value,'21')
  assert.equal(find('visible_api_keys_count','authenticated-key')?.value,'0')
  assert.equal(find('daily_event_count',at+'/event/MessageSentCount')?.value,'5')
  assert.equal(find('daily_message_count',at+'/message/MessageSentCount')?.value,'3')
  assert.equal(find('daily_message_delay_seconds',at+'/message/EventClickDelay')?.unit,'seconds')
  assert.ok(page.observations.every(p=>p.coverage==='resource'&&!p.currency&&!p.resourceId.includes(key.keyId)))
})
test('Mailjet count-only responses refuse rows or inconsistent counters, without losing other reports',async()=>{
  for(const body of [{Count:1,Total:1,Data:[{Email:'private'}]},{Count:1,Total:7,Data:[]},{Count:0,Total:0,Data:[],has_more:true}]){
    const page=await collectProviderPage('mailjet',{...key,apiRegion:'us'},now,undefined,(input,init)=>
      new URL(String(input)).pathname.endsWith('/contact')?Promise.resolve(Response.json(body)):fetchMailjet(input,init))
    assert.ok(!page.observations.some(p=>p.metricId==='mailjet.contacts_count'))
    assert.ok(page.observations.some(p=>p.metricId==='mailjet.lifetime_messages_sent'))
    assert.ok(page.sources?.some(s=>s.id==='mailjet-contacts-count'&&s.error==='invalid_response'))
  }
})
test('Mailjet rejects inconsistent aliases, partial envelopes, duplicate rows and subsecond day mismatches',async()=>{
  for(const body of [aggregate({...stats,Timeslice:day+'T00:00:00.0001Z'}),aggregate({...stats,EventClickCount:2,Timeslice:start}),
    {...aggregate({...stats,Timeslice:start}),has_more:true}, {Count:2,Total:2,Data:[{...stats,Timeslice:start},{...stats,Timeslice:start}]}]){
    await assert.rejects(collectProviderHistory('mailjet',key,day,now,async()=>Response.json(body)),{code:'invalid_response'})
  }
})
test('Mailjet forbids unbounded lists, public key lookup, altered host and incorrect region before network',()=>{
  const manifest=findPlugin('mailjet')!.manifest
  for(const path of ['/v3/REST/contact','/v3/REST/apikey','/v3/REST/contact?countOnly=0','/v3/REST/statcounters?SourceID=1']){
    assert.throws(()=>createProviderHttp(manifest,{auth:'mailjet',path},key,()=>assert.fail('network access')),{code:'invalid_manifest'})
  }
  assert.throws(()=>createProviderHttp(manifest,{auth:'mailjet',path:'/v3/REST/contact?countOnly=1'}, {...key,apiRegion:'ca'},()=>assert.fail('network access')),{code:'invalid_credentials'})
})

test('Mailjet keeps a known day across midnight and refreshes only successful source families',async()=>{
  const receipt='2026-10-17T00:00:05.000Z'
  const page=await collectProviderPage('mailjet',{...key,apiRegion:'us'},now,undefined,(input,init)=>{
    const url=new URL(String(input))
    if(url.pathname.endsWith('/apikey'))return Promise.resolve(new Response(null,{status:403}))
    if(url.searchParams.get('CounterTiming')==='Event')return Promise.resolve(Response.json({Count:0,Total:0,Data:[]}))
    return fetchMailjet(input,init)
  },()=>receipt)
  assert.equal(page.error,undefined)
  assert.ok(page.sources?.some(s=>s.id==='mailjet-key-event-day'&&s.status==='no_data'))
  assert.ok(page.sources?.some(s=>s.id==='mailjet-visible-keys-count'&&s.error==='unauthorized'))
  assert.ok(page.refreshMetricIds?.includes('mailjet.daily_event_count'))
  assert.ok(!page.refreshMetricIds?.includes('mailjet.visible_api_keys_count'))
  assert.ok(!page.observations.some(p=>p.metricId==='mailjet.daily_event_count'))
  assert.equal(page.observations.find(p=>p.metricId==='mailjet.contacts_count')?.observedAt,receipt)
  assert.equal(page.observations.find(p=>p.metricId==='mailjet.daily_message_count')?.periodStart,day+'T00:00:00.000Z')
})

test('Mailjet rejects partial HTTP responses and duplicate keys, independently preserving accepted counts',async()=>{
  for(const response of [Response.json({Count:0,Data:[],Total:6},{status:206}),
    Response.json({Count:0,Data:[],Total:6},{headers:{'Content-Range':'items 0-1/8'}}),
    new Response('{"Count":0,"Data":[],"Total":6,"Total":7}',{headers:{'Content-Type':'application/json'}})]){
    const page=await collectProviderPage('mailjet',{...key,apiRegion:'us'},now,undefined,(input,init)=>
      new URL(String(input)).pathname.endsWith('/contactslist')?Promise.resolve(response):fetchMailjet(input,init))
    assert.ok(page.sources?.some(s=>s.id==='mailjet-contact-lists-count'&&s.error==='invalid_response'))
    assert.ok(!page.refreshMetricIds?.includes('mailjet.contact_lists_count'))
    assert.ok(page.observations.some(p=>p.metricId==='mailjet.lifetime_messages_sent'))
  }
})
