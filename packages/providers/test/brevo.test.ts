import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findProvider} from '../src/index.ts'
import {collectBrevoPage,readBrevoOrg} from '../brevo/adapter.ts'
import {brevoMetrics} from '../brevo/definition.ts'
import type {Manifest} from '../../plugin-sdk/src/index.ts'
const base=findProvider('brevo')!
const manifest:Manifest={...base,metrics:brevoMetrics.map(([key,unit,kind])=>({id:'brevo.'+key,unit,kind}))}
const day='2026-11-20',now='2026-11-22T15:00:00.000Z',org='5fa2b8c123456789abcdef01',credentials={apiKey:'fixture'}
const email={requests:7,delivered:5,hardBounces:0,softBounces:0,invalid:0,blocked:0,opens:4,uniqueOpens:2,clicks:1,uniqueClicks:1,spamReports:0,unsubscribed:0}
const account={organization_id:org,enterprise:true,email:'private@example.invalid',plan:[{type:'free',creditsType:'sendLimit',credits:0}],
  planVerticals:[{planCategory:'Marketing',planType:'free',name:'private plan',status:'active',users:{purchasedSeats:'2',usedSeats:'1'},credits:'250'}]}
function upstream(change:Record<string,unknown>={},calls:string[]=[],auth='api-key'):typeof fetch{return async (input,init)=>{
  const url=new URL(String(input));calls.push(url.pathname)
  assert.equal(url.origin,'https://api.brevo.com')
  assert.equal(new Headers(init?.headers).get(auth),auth==='authorization'?'Bearer fixture':'fixture')
  const date=url.searchParams.get('startDate')
  const sources:Record<string,unknown>={'/v3/account':account,'/v3/smtp/statistics/aggregatedReport':{range:'2026-11-22|2026-11-22',...email},
    '/v3/smtp/statistics/reports':{reports:[{date,...email}]},'/v3/transactionalSMS/statistics/reports':{reports:[{date,requests:12,delivered:0}]},
    '/v3/corporate/masterAccount':{id:12,currencyCode:'EUR',planInfo:{price:43,subAccounts:2,features:[{name:'MULTI_USER',quantity:10,used:15,remaining:0,usedOverages:5}]},email:'private@example.invalid'}}
  const response=change[url.pathname]??sources[url.pathname]
  assert.ok(response)
  return response instanceof Response?response:Response.json(response)
}}
test('Brevo account, enterprise and dated channel statistics retain only distinct native counts',async()=>{
  const calls:string[]=[]
  const page=await collectBrevoPage(manifest,credentials,now,upstream({},calls))
  assert.equal(page.error,undefined)
  assert.equal(new Set(calls).size,5)
  const point=(key:string)=>page.observations.find(p=>p.metricId==='brevo.'+key)
  assert.equal(point('account_plan_credits')?.value,'0')
  assert.equal(point('vertical_purchased_seats')?.value,'2')
  assert.equal(point('master_feature_used')?.value,'15')
  assert.equal(point('master_feature_remaining')?.value,'0')
  assert.equal(point('today_requests')?.reportedDate,'2026-11-22')
  assert.equal(point('daily_event_count')?.reportedDate,'2026-11-21')
  assert.equal(point('daily_event_count')?.periodStart,undefined)
  assert.ok(!page.observations.some(p=>p.unit==='money'))
  assert.ok(!JSON.stringify(page).includes('private'))
})
test('Brevo rejects mismatched dates, duplicate rows and partial responses without losing healthy sources',async()=>{
  for(const reports of [[{date:'2020-01-01',...email}],[{date:day,...email},{date:day,...email}], [{date:day,...email,opens:-1}]]){
    const page=await collectBrevoPage(manifest,credentials,now,upstream({'/v3/smtp/statistics/reports':{reports}}),day)
    assert.equal(page.error,'invalid_response')
    assert.ok(page.observations.every(p=>p.metricId==='brevo.daily_sms_event_count'))
  }
  const empty=await collectBrevoPage(manifest,credentials,now,upstream({'/v3/smtp/statistics/reports':{reports:[]},
    '/v3/transactionalSMS/statistics/reports':{reports:[]}}),day)
  assert.equal(empty.observations.length,0)
  assert.ok(empty.sources?.every(s=>s.status==='no_data'))
})
test('Brevo OAuth verifies the organization before reading period data and excludes the enterprise path',async()=>{
  assert.equal(await readBrevoOrg(manifest,'fixture',upstream({},[],'authorization')),org)
  const calls:string[]=[]
  await assert.rejects(collectBrevoPage(manifest,credentials,now,upstream({},calls,'authorization'),day,undefined,{expectedOrg:'another-org'}),{code:'unauthorized'})
  assert.deepEqual(calls,['/v3/account'])
  const good:string[]=[]
  const page=await collectBrevoPage(manifest,credentials,now,upstream({},good,'authorization'),undefined,undefined,{expectedOrg:org})
  assert.equal(page.error,undefined)
  assert.equal(good.length,4)
  assert.ok(!good.includes('/v3/corporate/masterAccount'))
})
test('Brevo preserves read-only scope, unknown credits, enterprise demotion and independent throttle evidence',async()=>{
  const calls:string[]=[]
  const input={...account,enterprise:false,plan:[{type:'free',creditsType:'sendLimit',credits:null}],planVerticals:[]}
  const page=await collectBrevoPage(manifest,credentials,now,upstream({'/v3/account':input,
    '/v3/smtp/statistics/reports':new Response(null,{status:429,headers:{'retry-after':'60'}})},calls))
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  assert.ok(!calls.includes('/v3/corporate/masterAccount'))
  assert.ok(!page.observations.some(p=>p.metricId==='brevo.account_plan_credits'))
  assert.ok(!page.refreshMetricIds?.includes('brevo.account_plan_credits'))
  assert.ok(page.refreshMetricIds?.includes('brevo.master_feature_used'))
  assert.ok(page.observations.some(p=>p.metricId==='brevo.daily_sms_event_count'))
})
test('Brevo refuses conflicting plan rows, incomplete envelopes and dates beyond confirmed local-day coverage',async()=>{
  const dup={...account,planVerticals:[account.planVerticals[0],account.planVerticals[0]]}
  const page=await collectBrevoPage(manifest,credentials,now,upstream({'/v3/account':dup,
    '/v3/smtp/statistics/aggregatedReport':{range:'2026-11-22|2026-11-22',requests:5,is_partial:true}}))
  assert.equal(page.error,'invalid_response')
  assert.ok(!page.observations.some(p=>p.metricId.startsWith('brevo.vertical_')||p.metricId.startsWith('brevo.today_')))
  const before='2026-11-21T11:59:59.000Z'
  await assert.rejects(collectBrevoPage(manifest,credentials,before,async()=>assert.fail('premature read'),day),{code:'invalid_timestamp'})
  const atBoundary=await collectBrevoPage(manifest,credentials,'2026-11-21T12:00:00.000Z',upstream(),day)
  assert.ok(atBoundary.observations.every(p=>p.reportedDate===day))
})
function childApi(ids:readonly number[],change:Record<string,unknown>={},detailCalls:string[]=[]):typeof fetch{
  return async(input,init)=>{
    const url=new URL(String(input))
    const endpoint='/v3/corporate/subAccount'
    if(!url.pathname.startsWith(endpoint))return upstream()(input,init)
    assert.equal(new Headers(init?.headers).get('api-key'),'fixture')
    const offset=Number(url.searchParams.get('offset')??0)
    const detail=url.pathname.slice(endpoint.length+1)
    if(!detail)assert.equal(url.search,'?limit=4&offset='+offset)
    else {assert.equal(url.search,'');detailCalls.push(detail)}
    const body=change[detail||'page'+offset]??(detail?{email:'customer@example.invalid',planInfo:{credits:{emails:{quantity:600,remaining:0}},
      features:{salesUsers:{quantity:6,remaining:4},users:{remaining:0}}}}:{count:ids.length,subAccounts:ids.slice(offset,offset+4).map(id=>({id,active:true,companyName:'private'}))})
    return body instanceof Response?body:Response.json(body)
  }
}
test('Brevo Enterprise pages retain typed email and seat quantities for listed IDs, enforcing total through terminal page',async()=>{
  const ids=[19,14,45,2,7],seen:string[]=[],read=childApi(ids,{},seen)
  const first=await collectBrevoPage(manifest,credentials,now,read)
  assert.ok(first.nextCursor)
  const batch=await collectBrevoPage(manifest,credentials,now,read,undefined,undefined,undefined,first.nextCursor)
  assert.deepEqual(batch.resources?.map(x=>x.id),ids.slice(0,4).map(n=>'subaccount/'+n))
  assert.ok(batch.nextCursor)
  assert.equal(batch.completedResourcePrefixes,undefined)
  assert.ok(batch.observations.some(x=>x.resourceId==='subaccount/19'&&x.metricId==='brevo.subaccount_email_credit_remaining'&&x.value==='0'))
  assert.ok(!JSON.stringify(batch).includes('customer@example.invalid'))
  const final=await collectBrevoPage(manifest,credentials,now,read,undefined,undefined,undefined,batch.nextCursor)
  assert.deepEqual(final.completedResourcePrefixes,['subaccount/'])
  assert.equal(final.nextCursor,undefined)
  assert.deepEqual(seen,ids.map(String))
  const drift=await collectBrevoPage(manifest,credentials,now,childApi(ids,{page4:{count:8,subAccounts:[]}}),undefined,undefined,undefined,batch.nextCursor)
  assert.equal(drift.error,'invalid_response')
  assert.equal(drift.completedResourcePrefixes,undefined)
})
test('Brevo Enterprise empty inventories, rejected details, transient retries and repeated IDs are explicit',async()=>{
  const initial=await collectBrevoPage(manifest,credentials,now,upstream())
  const run=(fetcher:typeof fetch)=>collectBrevoPage(manifest,credentials,now,fetcher,undefined,undefined,undefined,initial.nextCursor)
  const empty=await run(childApi([]))
  assert.deepEqual(empty.resources,[])
  assert.deepEqual(empty.completedResourcePrefixes,['subaccount/'])
  const partial=await run(childApi([1,2],{'1':new Response(null,{status:403})}))
  assert.equal(partial.error,'unauthorized')
  assert.ok(partial.observations.some(p=>p.metricId==='brevo.subaccount_sales_user_quantity'&&p.resourceId==='subaccount/2'))
  assert.ok(!partial.refreshResourceMetrics?.some(r=>r.resourceId==='subaccount/1'&&r.metricIds.includes('brevo.subaccount_email_credit_remaining')))
  const throttled=await run(childApi([1,2],{'2':new Response(null,{status:429,headers:{'retry-after':'120'}})}))
  assert.equal(throttled.error,'rate_limited')
  assert.equal(throttled.observations.length,0)
  assert.equal(throttled.resources,undefined)
  assert.ok(throttled.retryAt)
  assert.equal((await run(childApi([1,1]))).error,'invalid_response')
})
test('Brevo child continuations cannot select a bearer/past day or turn a detached detail into a measurement',async()=>{
  const first=await collectBrevoPage(manifest,credentials,now,upstream())
  assert.ok(first.nextCursor)
  const fail:typeof fetch=async()=>assert.fail('unexpected network read')
  for(const cursor of ['brevo-sub/12/1/7','brevo-sub/12/0/4','brevo-sub/12/4/4','brevo-sub/12/0/https://example.invalid']){
    await assert.rejects(collectBrevoPage(manifest,credentials,now,fail,undefined,undefined,undefined,cursor),{code:'unsupported_cursor'})
  }
  await assert.rejects(collectBrevoPage(manifest,credentials,now,fail,undefined,undefined,{expectedOrg:org},first.nextCursor),{code:'unsupported_cursor'})
  await assert.rejects(collectBrevoPage(manifest,credentials,now,fail,day,undefined,undefined,first.nextCursor),{code:'unsupported_cursor'})
  const p=await collectBrevoPage(manifest,credentials,now,childApi([1],{'1':{id:2,planInfo:{credits:{sms:{quantity:1}}}}}),
    undefined,undefined,undefined,first.nextCursor)
  assert.equal(p.error,'invalid_response')
  assert.deepEqual(p.observations.map(x=>x.metricId),['brevo.subaccount_active'])
})
