import assert from 'node:assert/strict'
import {test} from 'node:test'
import {findPlugin} from '../src/index.ts'
import {collectPlivoPage} from '../plivo/adapter.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
const authId='MAfixtureAccount01',credentials={authId,apiKey:'fixture'}
const manifest=()=>findPlugin('plivo')!.manifest
const now='2026-11-14T12:00:00.000Z',day='2026-11-13',sub='SAfixtureChild01'
const row={product:'message',type:'sms',country:'IN',direction:'outbound',total_units:0,total_amount:0}
function summary(url:URL){
 const start=url.searchParams.get('from_date')+'T00:00:00Z',end=url.searchParams.get('to_date')+'T00:00:00Z'
 const daily=url.searchParams.get('granularity')==='day',later=url.searchParams.has('page_token')
 return {api_id:'request',meta:{auth_id:authId,from_date:start,to_date:end,currency:'INR',granularity:daily?'day':'month',page_size:daily?100:1,
  ...(!later?{total_spend:-1.203000000000001,subaccount_spend:{[sub]:0.125}}:{}),...(daily&&!later?{next_page_token:'page+/=2'}:{})},
  usage:daily?[{...row,from_date:start,to_date:end,...(later?{product:'voice',type:'pstn',total_units:2,duration_seconds:65.5,total_amount:0.125,subaccount_auth:sub}:{})}]:[],
  ...(!later?{other_charges:[{from_date:start,to_date:end,total_units:1,total_amount:12.5,description:'Number Charges'}]}:{})}
}
function fixture(change?:(url:URL,body:ReturnType<typeof summary>)=>unknown):typeof fetch{
 return async(input,init)=>{
  const url=new URL(String(input))
  assert.equal(url.origin,'https://api.plivo.com')
  assert.equal(init?.method,'GET')
  assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa(authId+':fixture'))
  if(url.pathname.endsWith('/UsageSummary/')){
   assert.ok(!url.searchParams.has('subaccount_auth'))
   const body=summary(url)
   const changed=change?.(url,body)??body
   return changed instanceof Response?changed:Response.json(changed)
  }
  return Response.json({auth_id:authId,cash_credits:'5.07',account_type:'developer',billing_mode:'prepaid',auto_recharge:false,address:'private'})
 }
}
test('Plivo imports a first-page signed parent total, separately paginated native quantities, two monthly gauges and USD-profile balance',async()=>{
 const p=await collectPlivoPage(manifest(),credentials,now,fixture())
 assert.equal(p.error,undefined)
 const by=(id:string,resource?:string)=>p.observations.find(x=>x.metricId==='plivo.'+id&&(!resource||x.resourceId===resource))
 assert.equal(by('account_balance')?.currency,'USD')
 const total=by('daily_reported_spend')!
 assert.deepEqual([total.value,total.currency,total.coverage,total.periodStart,total.periodEnd,total.costEvidence],
 ['-1.203000000000001','INR','account',day+'T00:00:00.000Z','2026-11-14T00:00:00.000Z',{billingAccountId:authId}])
 assert.equal(by('daily_message_segments')?.value,'0')
 assert.equal(by('daily_duration_seconds')?.value,'65.5')
 assert.equal(by('daily_subaccount_spend','subaccount/'+sub)?.value,'0.125')
 assert.equal(by('automatic_recharge_enabled')?.value,'0')
 assert.equal(p.observations.filter(x=>x.kind==='cost').length,1)
 assert.ok(by('month_to_date_reported_spend')&&by('closed_month_reported_spend'))
 assert.ok(!JSON.stringify(p).includes('private'))
})
test('Plivo retains the native first-page account total when second page fails and never refreshes incomplete product details',async()=>{
 const p=await collectPlivoPage(manifest(),credentials,now,fixture(url=>url.searchParams.has('page_token')?new Response(null,{status:429,headers:{'Retry-After':'300'}}):undefined),day)
 assert.equal(p.error,'rate_limited')
 assert.ok(p.retryAt)
 assert.equal(p.observations.filter(x=>x.kind==='cost').length,1)
 assert.ok(!p.observations.some(x=>x.metricId==='plivo.daily_product_spend'))
 assert.ok(p.sources?.some(s=>s.id==='plivo-day-traffic'&&s.status==='unavailable'))
})
test('Plivo rejects contradictory scope, fractional bounds and whole-report errors before emitting money',async()=>{
 for(const change of [{auth_id:'MAwrongAccount'},{subaccount_auth:sub},{to_date:'2026-11-14T00:00:00.0001Z'},{currency:''},{from_date:'2026-11-12T00:00:00Z'}]){
  await assert.rejects(collectPlivoPage(manifest(),credentials,now,fixture((_,v)=>({...v,meta:{...v.meta,...change}})),day),{code:'invalid_response'})
 }
 await assert.rejects(collectPlivoPage(manifest(),credentials,now,fixture((_,v)=>({...v,error:'partial returned'})),day),{code:'invalid_response'})
})
test('Plivo rejects duplicate detail dimensions across pages while preserving authoritative total and signed precision',async()=>{
 const p=await collectPlivoPage(manifest(),credentials,now,fixture((url,b)=>url.searchParams.has('page_token')?
  {...b,usage:[{...row,from_date:b.meta.from_date,to_date:b.meta.to_date}]}:b),day)
 assert.equal(p.error,'invalid_response')
 assert.ok(p.observations.some(x=>x.metricId==='plivo.daily_reported_spend'))
 assert.ok(!p.observations.some(x=>x.metricId==='plivo.daily_product_spend'))
})
test('Plivo summary client rejects arbitrary paths, body, undocumented filtering and a cursor before page one',async()=>{
 for(const path of ['/v1/Account/{authId}/Subaccount/','/v1/Account/{authId}/UsageSummary/?subaccount_auth=x']){
  assert.throws(()=>createProviderHttp(manifest(),{auth:'basic',path,plivoRead:'day'},credentials,()=>assert.fail('network'),undefined,now),{code:'invalid_manifest'})
 }
 const http=createProviderHttp(manifest(),{auth:'basic',path:'/v1/Account/{authId}/UsageSummary/',plivoRead:'day'},credentials,()=>assert.fail('network'),undefined,now)
 await assert.rejects(http.get('injected'),{code:'unsupported_cursor'})
})

test('Plivo exposes overlapping non-telecom rows with their native interval, suppresses free-text labels and preserves explicit zero',async()=>{
 const page=await collectPlivoPage(manifest(),credentials,now,fixture((u,b)=>u.searchParams.has('page_token')?b:
  {...b,meta:{...b.meta,total_spend:0},other_charges:[{description:'private phone number',from_date:'2026-11-01T00:00:00Z',to_date:'2026-12-01T00:00:00Z',total_amount:0,total_units:0}]}),day)
 assert.equal(page.error,undefined)
 const fee=page.observations.find(x=>x.metricId==='plivo.reported_other_charge_amount')!
 assert.equal(fee.periodStart,'2026-11-01T00:00:00.000Z')
 assert.equal(fee.periodEnd,'2026-12-01T00:00:00.000Z')
 assert.equal(fee.kind,'gauge')
 assert.equal(fee.value,'0')
 assert.equal(page.observations.find(x=>x.metricId==='plivo.daily_reported_spend')?.value,'0')
 assert.ok(!JSON.stringify(page).includes('private phone number'))
})

test('Plivo preserves missing child evidence and prevents stale, incomplete optional durations or surcharge components from becoming zero',async()=>{
 const p=await collectPlivoPage(manifest(),credentials,now,fixture((url,b)=>{
   if(url.searchParams.get('granularity')!=='day')return b
   const meta={...b.meta};delete meta.subaccount_spend
   const entry=b.usage[0]!
   return {...b,meta,usage:[{...entry,product:'voice',type:url.searchParams.has('page_token')?'sip':'pstn',total_units:1,
    ...(url.searchParams.has('page_token')?{duration_seconds:20}:{})}]}
 }))
 assert.ok(p.sources?.some(s=>s.id==='plivo-day-subaccounts'&&s.error==='invalid_response'))
 assert.ok(!p.refreshMetricIds?.includes('plivo.daily_subaccount_spend'))
 assert.ok(p.observations.some(x=>x.metricId==='plivo.daily_calls'&&x.value==='2'))
 assert.ok(!p.observations.some(x=>x.metricId==='plivo.daily_duration_seconds'||x.metricId==='plivo.daily_product_surcharge'))
})
test('Plivo never follows a repeated cursor, sixth day page, or currency change across a traversal',async()=>{
 for(const variant of ['repeat','sixth','change']){
  let reads=0
  const p=await collectPlivoPage(manifest(),credentials,now,fixture((_,b)=>{
   reads++
   if(reads===1)return b
   const cursor=variant==='repeat'?'page+/=2':String(reads)
   return {...b,meta:{...b.meta,...(variant==='change'?{currency:'USD'}:{next_page_token:cursor})},
    usage:b.usage.map(row=>({...row,type:'type'+reads}))}
  }),day)
  assert.ok(reads<=5)
  assert.equal(p.error,'invalid_response')
  assert.ok(p.observations.some(x=>x.metricId==='plivo.daily_reported_spend'))
  assert.ok(!p.observations.some(x=>x.metricId==='plivo.daily_product_spend'))
 }
})
test('Plivo first-of-month snapshot omits a zero-length MTD and keeps monthly and daily evidence outside each other',async()=>{
 const calls:URL[]=[]
 const source=fixture()
 const page=await collectPlivoPage(manifest(),credentials,'2026-12-01T00:00:00Z',async(input,init)=>{
  calls.push(new URL(String(input)));return source(input,init)
 })
 assert.equal(page.error,undefined)
 assert.ok(page.sources?.some(s=>s.id==='plivo-month-to-date-total'&&s.status==='no_data'))
 assert.ok(!calls.some(url=>url.searchParams.has('from_date')&&url.searchParams.get('from_date')===url.searchParams.get('to_date')))
 assert.equal(page.observations.filter(x=>x.kind==='cost').length,1)
 assert.equal(page.observations.find(x=>x.metricId==='plivo.closed_month_reported_spend')?.periodStart,'2026-11-01T00:00:00.000Z')
})
test('Plivo rejects contradictory balance currency and a partial HTTP 200 response while retaining independent cost evidence',async()=>{
 for(const flags of [{success:false},{isSuccess:false},{ok:false},{is_complete:false},{currency:'INR'}]){
  const body={auth_id:authId,cash_credits:'3',...flags}
  const source=fixture()
  const page=await collectPlivoPage(manifest(),credentials,now,(input,init)=>String(input).includes('UsageSummary')?
    source(input,init):Promise.resolve(Response.json(body)))
  assert.ok(page.sources?.some(s=>s.id==='plivo-account'&&s.error==='invalid_response'))
  assert.ok(!page.refreshMetricIds?.includes('plivo.account_balance'))
  assert.equal(page.observations.find(x=>x.metricId==='plivo.daily_reported_spend')?.currency,'INR')
 }
 const page=await collectPlivoPage(manifest(),credentials,now,fixture((u,b)=>u.searchParams.has('page_token')?
   Response.json(b,{headers:{'Content-Range':'items 10-20/30'}}):b),day)
 assert.equal(page.error,'invalid_response')
 assert.ok(!page.observations.some(x=>x.metricId==='plivo.daily_product_spend'))
})
