import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/index.ts'
import {collectPostmarkAccountPage,collectPostmarkServerPage,listPostmarkResources} from '../src/postmark-account.ts'
const manifest=findProvider('postmark')!,now='2026-07-17T04:59:59Z',day='2026-07-15',account={accountToken:'account-fixture'}
const descriptors=[{ID:'transactional',ServerID:77,MessageStreamType:'Transactional',ArchivedAt:null,Description:'private'},
 {ID:'broadcasts',ServerID:77,MessageStreamType:'Broadcasts',ArchivedAt:'2026-07-10T01:01:01-04:00'},
 {ID:'inbound',ServerID:77,MessageStreamType:'Inbound',ArchivedAt:null}]
function fixture(change?:(url:URL)=>Response|undefined):typeof fetch{
 return async(input,init)=>{
  const url=new URL(String(input)),headers=new Headers(init?.headers)
  assert.equal(url.origin,'https://api.postmarkapp.com')
  assert.equal(init?.method,'GET')
  const isAccount=url.pathname.startsWith('/servers')
  assert.equal(headers.get('x-postmark-account-token'),isAccount?'account-fixture':null)
  assert.equal(headers.get('x-postmark-server-token'),isAccount?null:'server-fixture')
  const changed=change?.(url)
  if(changed)return changed
  const server={ID:77,Name:'Server 77',DeliveryType:'Sandbox',ApiTokens:['server-fixture'],InboundHookUrl:'private'}
  if(url.pathname==='/servers')return Response.json({TotalCount:1,Servers:[server]})
  if(url.pathname==='/servers/77')return Response.json(server)
  if(url.pathname==='/message-streams')return Response.json({TotalCount:3,MessageStreams:descriptors})
  if(url.pathname==='/deliverystats')return Response.json({InactiveMails:0,Bounces:[{Name:'All',Count:3},{Type:'HardBounce',Name:'ignored',Count:3}]})
  assert.equal(url.searchParams.get('fromdate'),day)
  assert.equal(url.searchParams.get('todate'),day)
  if(url.pathname==='/stats/outbound/sends')return Response.json({Sent:9,Days:[{Date:day,Sent:9}]})
  assert.equal(url.pathname,'/stats/outbound')
  const stream=url.searchParams.get('messagestream')
  return Response.json({Sent:stream==='broadcasts'?2:stream?7:9,Bounced:0,SMTPApiErrors:2,SpamComplaintsRate:0.125,
    TotalClicks:4,UniqueLinksClicked:3,Tracked:4,WithClientRecorded:0})
 }
}
test('Postmark validates the EST day, keeps one server total and separates archived and live stream subsets and stock counts',async()=>{
 const p=await collectPostmarkAccountPage(manifest,account,now,fixture())
 assert.equal(p.error,undefined)
 const by=(key:string)=>p.observations.filter(row=>row.metricId==='postmark.'+key)
 assert.deepEqual(by('daily_emails_sent').map(r=>[r.value,r.resourceId,r.periodEnd]),[['9','server/77','2026-07-16T05:00:00.000Z']])
 assert.deepEqual(by('stream_daily_emails_sent').map(r=>r.value).sort(),['2','7'])
 assert.equal(by('daily_spam_complaint_rate')[0]?.value,'0.125')
 assert.equal(by('server_sandbox')[0]?.value,'1')
 assert.equal(by('inactive_addresses')[0]?.value,'0')
 assert.equal(p.observations.filter(x=>x.unit==='money').length,0)
 assert.ok(!JSON.stringify(p).includes('fixture')&&!JSON.stringify(p).includes('private'))
})
test('Postmark rejects inventory claims with false completion or changing TotalCount and does not persist tokens',async()=>{
 const resource={ID:77,Name:'Server',ApiTokens:['private']}
 for(const body of [{TotalCount:2,Servers:[]},{TotalCount:0,Servers:[],isTruncated:true},{TotalCount:1,Servers:[resource],ErrorCode:20}]){
  await assert.rejects(listPostmarkResources(manifest,account,now,async()=>Response.json(body)),{code:'invalid_response'})
 }
 const first=await listPostmarkResources(manifest,account,now,async()=>Response.json({TotalCount:2,Servers:[resource]}))
 assert.equal(first.nextCursor,'v1:1:2')
 await assert.rejects(listPostmarkResources(manifest,account,now,async()=>Response.json({TotalCount:1,Servers:[]}),first.nextCursor),{code:'invalid_response'})
})
test('Postmark server token keeps working when streams are forbidden and records retry on a rate-limited delivery source',async()=>{
 const p=await collectPostmarkServerPage(manifest,{apiKey:'server-fixture'},now,fixture(url=>url.pathname==='/message-streams'?
  new Response(null,{status:403}):url.pathname==='/deliverystats'?new Response(null,{status:429,headers:{'Retry-After':'60'}}):undefined))
 assert.equal(p.error,'rate_limited')
 assert.ok(p.retryAt)
 assert.ok(p.observations.some(row=>row.metricId==='postmark.daily_emails_sent'&&row.resourceId==='server'))
 assert.ok(!p.observations.some(row=>row.metricId==='postmark.stream_daily_emails_sent'))
 assert.ok(!p.refreshResourceMetrics?.some(r=>r.metricIds.includes('postmark.inactive_addresses')))
})
test('Postmark retains prior stream detail after wrong-server, duplicate, truncated or over-budget results while reporting independent server usage',async()=>{
 const partial=[
  {TotalCount:1,MessageStreams:[{...descriptors[0],ServerID:88}]},
  {TotalCount:2,MessageStreams:[descriptors[0],descriptors[0]]},
  {TotalCount:0,MessageStreams:[],next_cursor:'more'},
  {TotalCount:11,MessageStreams:Array.from({length:11},(_,i)=>({...descriptors[0],ID:'stream'+i}))}
 ]
 for(const streams of partial){
  const p=await collectPostmarkAccountPage(manifest,account,now,fixture(url=>url.pathname==='/message-streams'?Response.json(streams):undefined))
  assert.ok(p.error)
  assert.ok(p.observations.some(r=>r.metricId==='postmark.daily_emails_sent'&&r.value==='9'))
  assert.ok(!p.observations.some(r=>r.metricId.startsWith('postmark.stream_daily_')))
  assert.ok(!p.refreshResourceMetrics?.some(r=>r.metricIds.includes('postmark.stream_daily_emails_sent')))
  assert.doesNotMatch(JSON.stringify(p),/server-fixture|account-fixture|private/)
 }
})
test('Postmark never marks a mismatched server overview, ambiguous error values or a fractional event count as authoritative',async()=>{
 for(const value of [{Sent:5,Bounced:0},{Sent:9,Bounced:0,ErrorCode:7},{Sent:9,TotalClicks:0.5},{SMTPApiErrors:1,SMTPAPIErrors:2}]){
  const p=await collectPostmarkAccountPage(manifest,account,now,fixture(url=>url.pathname==='/stats/outbound'&&!url.searchParams.has('messagestream')?Response.json(value):undefined))
  assert.equal(p.error,'invalid_response')
  assert.ok(p.observations.some(r=>r.metricId==='postmark.daily_emails_sent'))
  assert.ok(!p.refreshResourceMetrics?.some(r=>r.metricIds.includes('postmark.daily_bounced')))
 }
})
test('Postmark preserves exact native rates and accepts only a closed EST history day',async()=>{
 const p=await collectPostmarkAccountPage(manifest,account,now,fixture(),undefined,day)
 assert.equal(p.observations.find(r=>r.metricId==='postmark.daily_spam_complaint_rate')?.value,'0.125')
 assert.equal(p.observations.some(r=>r.metricId==='postmark.inactive_addresses'||r.metricId==='postmark.stream_archived'||r.metricId==='postmark.servers_visible'),false)
 const future=await collectPostmarkServerPage(manifest,{apiKey:'server-fixture'},now,async()=>assert.fail(),'2026-07-16')
 assert.deepEqual(future.observations,[])
})
