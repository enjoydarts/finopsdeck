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
const countPath='/v3/REST/campaignoverview?Sent=true&countOnly=1'
const activityPath='/v3/REST/campaignoverview?Sent=true&Limit=50'
const countSource='mailjet-sent-campaigns-count'
const activitySource='mailjet-sent-campaign-activity'
const countMetric='mailjet.sent_campaigns_count'
const activityMetrics=['mailjet.campaign_messages_processed','mailjet.campaign_messages_delivered',
  'mailjet.campaign_messages_opened','mailjet.campaign_messages_clicked']
const emptyPage={Count:0,Total:0,Data:[]}
const fetchMailjet:typeof fetch=async(input,init)=>{
  const url=new URL(String(input))
  assert.equal(url.origin,'https://api.us.mailjet.com')
  assert.equal(init?.method,'GET')
  assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa(key.keyId+':'+key.apiKey))
  if([countPath,activityPath].includes(url.pathname+url.search))return Response.json(emptyPage)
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
test('Mailjet regional snapshot isolates eight authenticated key sources and gives all aggregates their native dimensions',async()=>{
  const page=await collectProviderPage('mailjet',{...key,apiRegion:'us'},now,undefined,fetchMailjet)
  assert.equal(page.error,undefined)
  assert.equal(page.sources?.length,8)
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
  for(const path of ['/v3/REST/contact','/v3/REST/apikey','/v3/REST/contact?countOnly=0','/v3/REST/statcounters?SourceID=1',
    '/v3/REST/campaignoverview','/v3/REST/campaignoverview?Sent=false&countOnly=1',
    '/v3/REST/campaignoverview?Sent=true&Limit=1000',activityPath+'&Offset=50',activityPath+'&Sort=SendTimeStart+DESC',
    activityPath+'&Subject=sample','https://api.example.test'+activityPath]){
    assert.throws(()=>createProviderHttp(manifest,{auth:'mailjet',path},key,()=>assert.fail('network access')),{code:'invalid_manifest'})
  }
  assert.throws(()=>createProviderHttp(manifest,{auth:'mailjet',path:'/v3/REST/contact?countOnly=1'}, {...key,apiRegion:'ca'},()=>assert.fail('network access')),{code:'invalid_credentials'})
})

function campaignResponses(count:Response,activity:Response,routes:string[]=[]):typeof fetch{
  return async(input,init)=>{
    const url=new URL(String(input))
    if(!url.pathname.endsWith('/campaignoverview'))return fetchMailjet(input,init)
    assert.equal(url.origin,'https://api.us.mailjet.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa(key.keyId+':'+key.apiKey))
    const route=url.pathname+url.search
    routes.push(route)
    if(route===countPath)return count
    if(route===activityPath)return activity
    return assert.fail('unexpected campaign overview query')
  }
}
const rawJson=(body:string)=>new Response(body,{headers:{'Content-Type':'application/json'}})
const campaignPoints=(page:Awaited<ReturnType<typeof collectProviderPage>>)=>page.observations.filter(point=>
  point.metricId===countMetric||activityMetrics.includes(point.metricId))
const collectCampaigns=(count:Response,activity:Response,routes?:string[],receivedAt?:()=>string)=>
  collectProviderPage('mailjet',{...key,apiRegion:'us'},now,undefined,campaignResponses(count,activity,routes),receivedAt)

test('Mailjet reads a lossless overall sent campaign count and only the supplied message counters for each campaign',async()=>{
  const routes:string[]=[]
  const receipt='2026-10-16T02:00:02.000Z'
  const page=await collectCampaigns(rawJson('{"Count":9007199254740995,"Total":9007199254740995,"Data":[]}'),rawJson(`{
    "Count":2,"Total":2,"Data":[
      {"ID":9007199254740993,"IDType":"Campaign","ProcessedCount":9007199254740997,"DeliveredCount":9,
        "OpenedCount":2,"ClickedCount":0,"Title":"private-title","Subject":"private-subject",
        "SendTimeStart":1514764800,"Starred":false,"Status":2,"EditMode":"html2","EditType":"full",
        "ContactAlt":"private@example.test"},
      {"ID":9007199254740992,"IDType":"Campaign","DeliveredCount":0}
    ]}`),routes,()=>receipt)
  assert.equal(page.error,undefined)
  assert.deepEqual(routes.sort(),[activityPath,countPath])
  const points=campaignPoints(page)
  assert.deepEqual(points.map(p=>[p.metricId,p.resourceId,p.value,p.kind]),[
    [countMetric,'authenticated-key','9007199254740995','gauge'],
    [activityMetrics[0],'campaign/9007199254740993','9007199254740997','counter'],
    [activityMetrics[1],'campaign/9007199254740993','9','counter'],
    [activityMetrics[2],'campaign/9007199254740993','2','counter'],
    [activityMetrics[3],'campaign/9007199254740993','0','counter'],
    [activityMetrics[1],'campaign/9007199254740992','0','counter']
  ])
  for(const p of points){
    assert.equal(p.coverage,'resource')
    assert.equal(p.unit,'count')
    assert.equal(p.observedAt,receipt)
    assert.equal(p.reportedDate,undefined)
    assert.equal(p.periodStart,undefined)
    assert.equal(p.periodEnd,undefined)
    assert.equal(p.currency,undefined)
    assert.equal(p.costEvidence,undefined)
  }
  assert.doesNotMatch(JSON.stringify(page),/private-title|private-subject|private@example\.test/)
  assert.ok([countMetric,...activityMetrics].every(metric=>page.refreshMetricIds?.includes(metric)))
})

test('Mailjet accepts an empty campaign page and caps campaign activity at 50 rows',async()=>{
  const empty=await collectCampaigns(Response.json(emptyPage),Response.json(emptyPage))
  assert.equal(empty.error,undefined)
  assert.deepEqual(campaignPoints(empty).map(p=>[p.metricId,p.value]),[[countMetric,'0']])
  assert.ok(empty.sources?.some(s=>s.id===activitySource&&s.status==='no_data'))
  assert.ok(activityMetrics.every(metric=>empty.refreshMetricIds?.includes(metric)))
  const rows=Array.from({length:51},(_,i)=>({ID:i+1,IDType:'Campaign',ProcessedCount:0,DeliveredCount:0,OpenedCount:0,ClickedCount:0}))
  for(const size of [50,51]){
    const routes:string[]=[]
    const page=await collectCampaigns(Response.json({Count:0,Total:99,Data:[]}),
      Response.json({Count:size,Total:size,Data:rows.slice(0,size)}),routes)
    assert.deepEqual(routes.sort(),[activityPath,countPath])
    assert.equal(page.error,size===50?undefined:'invalid_response')
    assert.equal(campaignPoints(page).find(p=>p.metricId===countMetric)?.value,'99')
    assert.equal(campaignPoints(page).filter(p=>activityMetrics.includes(p.metricId)).length,size===50?200:0)
  }
})

test('Mailjet rejects malformed activity pages without refreshing campaign metrics or losing the valid overall count',async()=>{
  const row={ID:29,IDType:'Campaign',ProcessedCount:5}
  for(const body of [{...aggregate(row),Total:2},{...aggregate(row),Count:0},{...aggregate(row),Count:'1'},
    {...aggregate(row),next:'private-cursor'}, {Count:2,Total:2,Data:[row,row]},
    aggregate({...row,IDType:'AX'}),aggregate({...row,ID:'29'}),aggregate({...row,ID:0}),aggregate({...row,ID:-1}),
    aggregate({...row,ProcessedCount:-1}),aggregate({...row,OpenedCount:0.5}),aggregate({...row,DeliveredCount:'0'}),
    aggregate({...row,ClickedCount:null})]){
    const page=await collectCampaigns(Response.json({Count:0,Total:3,Data:[]}),Response.json(body))
    assert.deepEqual(campaignPoints(page).map(p=>[p.metricId,p.value]),[[countMetric,'3']])
    assert.ok(page.sources?.some(s=>s.id===activitySource&&s.error==='invalid_response'))
    assert.ok(activityMetrics.every(metric=>!page.refreshMetricIds?.includes(metric)))
  }
})

test('Mailjet rejects inconsistent count-only responses without refreshing the overall count',async()=>{
  const activity={ID:27,IDType:'Campaign',ClickedCount:1}
  for(const body of [{Count:1,Total:1,Data:[activity]},{Count:1,Total:2,Data:[]},{Count:0,Total:-1,Data:[]},
    {Count:0,Total:'1',Data:[]},{Count:0,Total:1},{...emptyPage,has_more:true}]){
    const page=await collectCampaigns(Response.json(body),Response.json(aggregate(activity)))
    assert.deepEqual(campaignPoints(page).map(p=>[p.metricId,p.value]),[[activityMetrics[3],'1']])
    assert.ok(page.sources?.some(s=>s.id===countSource&&s.error==='invalid_response'))
    assert.ok(!page.refreshMetricIds?.includes(countMetric))
  }
})

test('Mailjet campaign reads preserve successful sources and normal permission and throttle handling',async()=>{
  for(const [status,error] of [[403,undefined],[401,'unauthorized'],[429,'rate_limited']] as const){
    const page=await collectCampaigns(Response.json({Count:0,Total:1,Data:[]}),new Response(null,{status,headers:{'Retry-After':'60'}}))
    assert.equal(page.error,error)
    assert.equal(page.sources?.find(s=>s.id===activitySource)?.error,status===429?'rate_limited':'unauthorized')
    assert.ok(page.refreshMetricIds?.includes(countMetric))
    assert.ok(activityMetrics.every(metric=>!page.refreshMetricIds?.includes(metric)))
    if(status===429)assert.ok(page.retryAt)
  }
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
