import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory} from '../src/index.ts'

const at='2026-08-19T13:00:00Z',date='2026-08-18',credentials={apiKey:'fixture'}
const start='2026-08-01T13:14:15.123Z',end='2026-09-01T13:14:15.123Z'
const live={delivery_count:7,delivery_rate:0.875,bounce_count:0,bounce_rate:0,open_count:2,open_rate:0.25,
 click_count:0,click_rate:0,spam_count:0,spam_rate:0}
const marketing={...live,sent_count:8,unsubscription_count:0,unsubscription_rate:0}
const billing={billing:{cycle_start:start,cycle_end:end},sending:{plan:{name:'Basic 10K'},usage:{sent_messages_count:{current:0,limit:0}}},
 testing:{plan:{name:'Individual'},usage:{sent_messages_count:{current:8,limit:7},forwarded_messages_count:{current:0,limit:4}}}}
function fixture(ids:number[]=[42],custom:Record<string,unknown>={},requests:URL[]=[]):typeof fetch{
 return async(input,init)=>{
  const u=new URL(String(input));requests.push(u)
  assert.equal(u.origin,'https://mailtrap.io');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+credentials.apiKey)
  const path=u.pathname,dated=path.endsWith('/stats/date')||path==='/api/marketing/stats'
  assert.deepEqual(Object.fromEntries(u.searchParams),dated?{start_date:date,end_date:date}:{})
  const data=custom[path]??(path==='/api/accounts'?ids.map(id=>({id,name:'private@email.invalid',access_levels:[10]})):
   path==='/api/billing/usage'?billing:path==='/api/marketing/stats'?{data:marketing}:
   /^(?:\/api\/stats\/date|\/api\/accounts\/[1-9]\d*\/stats\/date)$/.test(path)?[{date,stats:live}]:assert.fail('unknown URL'))
  return data instanceof Response?data:Response.json(data)
 }
}
test('Mailtrap separates token-visible sending, account marketing and pooled subscription quotas',async()=>{
 const requests:URL[]=[],p=await collectProviderPage('mailtrap',credentials,at,undefined,fixture([42],{},requests))
 assert.equal(p.error,undefined);assert.equal(requests.length,4)
 const by=(id:string)=>p.observations.find(o=>o.metricId==='mailtrap.'+id)
 assert.equal(by('accessible_accounts')?.value,'1')
 assert.deepEqual([by('cycle_sending_sent_used')?.value,by('cycle_sending_sent_limit')?.value,
  by('cycle_sending_sent_limit')?.resourceId,by('cycle_sending_sent_limit')?.periodStart,by('cycle_sending_sent_limit')?.resetAt],
  ['0','0','billing/subscription',start,end])
 assert.equal(by('cycle_sandbox_sent_used')?.value,'8');assert.ok(!by('cycle_marketing_sent_used'))
 assert.deepEqual([by('daily_sending_delivery_count')?.value,by('daily_sending_delivery_count')?.resourceId,
  by('daily_sending_delivery_count')?.coverage,by('daily_sending_delivery_count')?.reportedDate,by('daily_sending_delivery_count')?.periodStart],
  ['7','account/42/sending','resource',date,undefined])
 assert.equal(by('daily_sending_delivery_rate')?.value,'87.5');assert.equal(by('daily_marketing_sent_count')?.coverage,'account')
 assert.ok(!JSON.stringify(p).includes('private@email.invalid'));assert.ok(p.observations.every(o=>o.unit!=='money'))
})
test('Mailtrap history validates date echoes, source permissions and uses the report date across receipt midnight',async()=>{
 const calls:URL[]=[],p=await collectProviderHistory('mailtrap',credentials,date,at,fixture([42],{
  '/api/stats/date':[{date:'2026-08-17',stats:live}],'/api/marketing/stats':{data:marketing}
 },calls),undefined,()=>'2026-08-20T00:00:00Z')
 assert.equal(p.error,'invalid_response');assert.equal(calls.length,3)
 assert.ok(p.observations.length>0&&p.observations.every(o=>o.metricId.includes('daily_marketing')&&o.reportedDate===date&&o.observedAt==='2026-08-20T00:00:00.000Z'))
 assert.ok(!calls.some(u=>u.pathname.match(/billing/)))
})

test('Mailtrap pages all visible account IDs independently of a legacy selection and pins date and inventory between jobs',async()=>{
 const ids=[10,9,8,7,6,5,4,3,2,1],requests:URL[]=[]
 const old={...credentials,accountId:'3'}
 const p=await collectProviderPage('mailtrap',old,at,undefined,fixture(ids,{},requests))
 assert.ok(p.nextCursor);assert.equal(requests.length,9)
 assert.ok(!requests.some(u=>u.pathname==='/api/billing/usage'||u.pathname==='/api/marketing/stats'))
 assert.deepEqual(p.resources?.map(r=>r.id),Array.from({length:10},(_,i)=>'account/'+(i+1)))
 assert.ok(p.refreshMetricIds?.includes('mailtrap.cycle_sending_sent_limit'))
 assert.ok(p.refreshResourceMetrics?.some(r=>r.resourceId==='account'&&r.descendants&&r.metricIds.includes('mailtrap.daily_marketing_sent_count')))
 assert.ok(!p.observations.some(o=>o.metricId.startsWith('mailtrap.cycle_')||o.metricId.startsWith('mailtrap.daily_marketing_')))
 const q=await collectProviderPage('mailtrap',old,'2026-08-20T13:00:00Z',p.nextCursor,fixture(ids,{},requests))
 assert.equal(q.nextCursor,undefined);assert.equal(q.resources,undefined)
 assert.deepEqual(q.observations.filter(o=>o.metricId==='mailtrap.daily_sending_delivery_count').map(o=>[o.resourceId,o.reportedDate]),
  [['account/9/sending',date],['account/10/sending',date]])
 assert.equal(requests.length,12)
 await assert.rejects(collectProviderPage('mailtrap',old,at,p.nextCursor,fixture(ids.slice(1))),{code:'unsupported_cursor'})
 const h=await collectProviderHistory('mailtrap',old,date,at,fixture(ids))
 assert.ok(h.nextCursor)
 const h2=await collectProviderHistory('mailtrap',old,date,at,fixture(ids),h.nextCursor)
 assert.ok(h2.observations.length);assert.equal(h2.resources,undefined)
})

test('Mailtrap uses an older account ID only for an explicitly scoped sending read after inventory permission denial',async()=>{
 const paths:URL[]=[],denied={'/api/accounts':new Response(null,{status:403})}
 const p=await collectProviderPage('mailtrap',{...credentials,accountId:'9'},at,undefined,fixture([],denied,paths))
 assert.equal(p.error,'unauthorized')
 assert.deepEqual(paths.map(u=>u.pathname),['/api/accounts','/api/accounts/9/stats/date'])
 assert.ok(p.observations.length&&p.observations.every(o=>o.resourceId==='account/9/sending'))
 assert.equal(p.refreshMetricIds,undefined)
 assert.ok(!p.refreshResourceMetrics?.some(r=>r.resourceId==='billing/subscription'))
 await assert.rejects(collectProviderPage('mailtrap',{...credentials,accountId:'9'},at,undefined,
  fixture([],{'/api/accounts':new Response(null,{status:500})})),{code:'upstream_error'})
})

test('Mailtrap withholds uncertain quota cycles and invalid numeric wire values without losing independent product statistics',async()=>{
 for(const raw of [
  {...billing,billing:{cycle_start:end,cycle_end:end}},
  {...billing,billing:{cycle_start:'2025-07-12T01:00:00Z',cycle_end:'2025-09-01T00:00:00Z'}},
  {...billing,billing:{cycle_start:'2026-08-01T13:14:15.123001Z',cycle_end:end}},
  {...billing,sending:{usage:{sent_messages_count:{current:'100',limit:200}}}},
  {...billing,has_more:true}
 ]){
  const page=await collectProviderPage('mailtrap',credentials,at,undefined,fixture([42],{'/api/billing/usage':raw}))
  assert.equal(page.sources?.find(s=>s.id==='mailtrap-billing-usage')?.status,'unavailable')
  assert.ok(!page.observations.some(o=>o.metricId.startsWith('mailtrap.cycle_')))
  assert.ok(page.observations.some(o=>o.metricId==='mailtrap.daily_sending_open_count'))
  assert.ok(!page.refreshMetricIds?.includes('mailtrap.cycle_sending_sent_limit'))
 }
 const zero=await collectProviderPage('mailtrap',credentials,at,undefined,fixture([],{}))
 assert.deepEqual(zero.observations.map(o=>[o.metricId,o.value]),[['mailtrap.accessible_accounts','0']])
 assert.ok(zero.refreshResourceMetrics?.some(r=>r.resourceId==='billing/subscription'));assert.deepEqual(zero.completedResourcePrefixes,['account/'])
 const partial=await collectProviderPage('mailtrap',credentials,at,undefined,fixture([42],{
  '/api/stats/date':[{date,stats:{delivery_rate:null,delivery_count:0}}],'/api/marketing/stats':{data:{...marketing,sent_count:null}}
 }))
 assert.deepEqual(partial.observations.filter(o=>o.metricId.startsWith('mailtrap.daily_')).map(o=>[o.metricId,o.value]),[['mailtrap.daily_sending_delivery_count','0']])
})

test('Mailtrap checks daily maturity and accounts for explicit 429, malformed rows and duplicates',async()=>{
 let reads=0
 await assert.rejects(collectProviderHistory('mailtrap',credentials,date,'2026-08-19T11:59:59.999Z',async()=>{
  reads++;return Response.json({})
 }),{code:'invalid_timestamp'})
 assert.equal(reads,0)
 for(const accounts of [[{id:1},{id:1}],[{id:'1'}],Array.from({length:1025},(_,id)=>({id:id+1})),
  {items:[],page:1},{error:'forbidden'}]){
  await assert.rejects(collectProviderPage('mailtrap',credentials,at,undefined,fixture([],{'/api/accounts':accounts})),
   {code:Array.isArray(accounts)&&accounts.length>1024?'response_too_large':'invalid_response'})
 }
 const denied=await collectProviderHistory('mailtrap',credentials,date,at,fixture([42],{
  '/api/stats/date':[{date,stats:live},{date,stats:live}],'/api/marketing/stats':new Response(null,{status:429,headers:{'Retry-After':'60'}})
 }))
 assert.equal(denied.error,'rate_limited');assert.ok(denied.retryAt);assert.equal(denied.observations.length,0)
 const none=await collectProviderHistory('mailtrap',credentials,date,at,fixture([42],{'/api/stats/date':[]}))
 assert.equal(none.sources?.find(s=>s.id.endsWith('/mailtrap-sending-stats'))?.status,'no_data')
})
