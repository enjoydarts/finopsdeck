import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage,findProvider} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const account='12345678-1234-4123-8123-123456789012'
const id='aaaaaaaa-1234-4123-8123-123456789012'
const asOf='2026-12-01T09:00:00.000Z',start='2026-11-30T00:00:00.000Z',end='2026-12-01T00:00:00.000Z'
const credentials={billingAccountUuid:account,apiKey:'fixture'}
const invoice={account_id:account,id,period_start:'2026-11-01',period_end:'2026-11-30',issued_at:'2026-12-01T00:03:00Z',
  subtotal:'792.40',tax_amount:'0',prepaid_credit_applied:'500',total_due:'292.40',status:'issued',currency:'USD'}
const header='period_start,period_end,project_id,project_name,model,requests,billed_requests,input_tokens,cached_input_tokens,output_tokens,spend,currency'
const csv=header+'\r\n2026-11-30,2026-11-30,'+id+',"private, name",test/model,2,1,18,2,9,0.000123456789,USD\r\n'
const sample: Record<string,any>={
  export:csv,
  balance:{balance:{account_id:account,as_of:asOf,balance:'-2.5',ledger_balance:'0',unposted_usage_amount:'2.5',currency:'usd'}},
  usage:{summary:{from_:start,to:end,record_count:1,total_amount:'18.1234567890123456789012',total_seconds:'9.5',currency:'USD'}},
  forecast:{forecast:{month:'2026-12',currency:'USD',accrued_amount:'12.40',projected_remaining:'180',predicted_total:'192.4',hourly_burn_rate:'3.75',active_lease_count:4}},
  invoices:{invoices:[invoice],total:1},
  transactions:{transactions:[{id,account_id:account,type:'refund',amount:'-0.125',billing_amount:'98',currency:'USD',created_at:start,description:'private'}],total:1},
  prices:{prices:[{id,model_id:id,request_class:'realtime',currency:'EUR',effective_at:start,expires_at:null,is_current:true,
    input_price_per_mtok:'0.1',output_price_per_mtok:'0.001',cached_input_price_per_mtok:null}],total:1},
  summary:{usage:{since:'2026-11-30T09:00:00Z',until:asOf,interval:'hour',requests:2,tokens:10,input_tokens:7,output_tokens:3,
    cached_tokens:2,reasoning_tokens:1,committed_tokens:10,by_model:[{slug:'some/model',requests:2,tokens:10,input_tokens:7,output_tokens:3,billing_mode:'committed'}],
    by_project:[{project_id:id,name:'private',requests:2,tokens:10,input_tokens:7,output_tokens:3,spend:1000}],by_user:[{email:'private@example.com'}]}}
}
type Edit=(source:string,page:number,row:any)=>unknown
function fetcher(edit?:Edit):typeof fetch {
  return async(input,init)=>{
    const url=new URL(String(input)),source=url.pathname.split('/').at(-1)!
    assert.equal(url.origin,'https://plane.aircloud.dev')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
    const body=edit?.(source,Number(url.searchParams.get('offset')),structuredClone(sample[source]))??sample[source]
    if(source==='export') {
      assert.equal(url.searchParams.get('group_by'),'project,model')
      assert.equal(url.searchParams.get('since'),'2026-11-30')
      assert.equal(url.searchParams.get('until'),'2026-12-01')
      if(typeof body==='string') return new Response(body,{headers:{'content-type':'text/csv; charset=utf-8'}})
    }
    return body instanceof Response ? body : Response.json(body)
  }
}
const collect=(edit?:Edit)=>collectProviderPage('aircloud',credentials,asOf,undefined,fetcher(edit))
test('Aircloud retains account-day spend, invoice components, forecasts and token rates independently',async()=>{
  const page=await collect()
  assert.equal(page.error,undefined)
  const get=(key:string)=>page.observations.find(row=>row.metricId==='aircloud.'+key)
  assert.deepEqual([get('daily_cost')?.value,get('daily_cost')?.costEvidence?.billingAccountId,get('daily_cost')?.periodStart],['18.1234567890123456789012',account,start])
  assert.equal(get('daily_usage_records')?.value,'1')
  assert.equal(get('available_balance')?.value,'-2.5')
  assert.equal(get('available_balance')?.providerUpdatedAt,asOf)
  assert.equal(get('predicted_total')?.quality,'estimated')
  assert.equal(get('hourly_burn_rate')?.unit,'money_per_hour')
  assert.equal(get('invoice_total_due')?.value,'292.4')
  assert.equal(get('invoice_prepaid_credit_applied')?.value,'500')
  assert.equal(get('transaction_amount')?.value,'-0.125')
  assert.equal(get('realtime_input_price')?.currency,'EUR')
  assert.equal(get('inference_committed_tokens')?.value,'10')
  assert.equal(get('daily_inference_spend')?.value,'0.000123456789')
  assert.equal(get('daily_inference_spend')?.resourceId,'account/'+account+'/project/'+id+'/model/test%2Fmodel')
  assert.doesNotMatch(JSON.stringify(page),/private@example|private"|API_KEY/)
  assert.deepEqual(page.observations.filter(r=>r.kind==='cost').map(r=>r.metricId),['aircloud.daily_cost'])
})
test('Aircloud withholds contradictory summary, shifted windows, partial HTTP and foreign IDs per source',async()=>{
  for(const edit of [
    (s:string,p:number,r:any)=>s==='usage'?{summary:{...r.summary,record_count:0}}:r,
    (s:string,p:number,r:any)=>s==='usage'?{summary:{...r.summary,from_:'2026-11-30T00:00:00.0001Z'}}:r,
    (s:string,p:number,r:any)=>s==='usage'?Response.json(r,{status:206}):r,
    (s:string,p:number,r:any)=>s==='usage'?{summary:{...r.summary,account_id:id}}:r
  ]){
    const result=await collect(edit)
    assert.equal(result.error,'invalid_response')
    assert.ok(!result.observations.some(r=>r.metricId==='aircloud.daily_cost'))
    assert.ok(result.observations.some(r=>r.metricId==='aircloud.available_balance'))
  }
})
test('Aircloud requires account identity before any scoped chargeback export and drops invalid CSV independently',async()=>{
  for(const bad of [
    csv+csv.split('\r\n')[1]+'\r\n',csv.replace('2026-11-30','2026-11-29'),csv.replace('cached_input_tokens','mystery'),
    csv.replace('"private, name"','"unterminated name'),csv.replace(',2,1,18',',2,5,18'),
    new Response(header+'\r\n',{headers:{'content-type':'text/csv','content-range':'bytes 0-128/600'}}),
    new Response(csv,{headers:{'content-type':'application/json'}})
  ]){
    const page=await collect((s,p,r)=>s==='export'?bad:r)
    assert.equal(page.error,'invalid_response')
    assert.ok(!page.observations.some(o=>o.metricId.startsWith('aircloud.daily_inference_')))
    assert.ok(page.observations.some(o=>o.metricId==='aircloud.daily_cost'))
  }
  let exports=0
  const page=await collect((s,p,r)=>{
    if(s==='export') exports++
    return s==='balance'?{balance:{...r.balance,account_id:id}}:r
  })
  assert.equal(exports,0)
  assert.ok(page.observations.some(r=>r.metricId==='aircloud.daily_cost'))
  assert.ok(!page.observations.some(r=>r.metricId.startsWith('aircloud.daily_inference_')))
})
test('Aircloud validates list totals, continuation size and duplicate IDs before replacing any rows',async()=>{
  const invoices=Array.from({length:50},(_,i)=>({...invoice,id:'bbbbbbbb-1234-4123-8123-'+String(i).padStart(12,'0')}))
  for(const mode of ['ok','duplicate','count_changed','short','over_budget']){
    const calls:number[]=[]
    const page=await collect((s,p,r)=>{
      if(s!=='invoices') return r
      calls.push(p)
      if(!p) return {invoices:mode==='short'?invoices.slice(0,49):invoices,total:mode==='over_budget'?201:51}
      return {invoices:[mode==='duplicate'?invoices[0]:invoice],total:mode==='count_changed'?52:51}
    })
    const result=page.observations.filter(o=>o.metricId==='aircloud.invoice_total_due')
    assert.equal(result.length,mode==='ok'?51:0)
    assert.deepEqual(calls,['over_budget','short'].includes(mode)?[0]:[0,50])
    assert.ok(page.observations.some(o=>o.metricId==='aircloud.daily_cost'))
  }
})
test('Aircloud refreshes explicit zeroes, rejects stale or inconsistent amounts and keeps forecast out of history',async()=>{
  const zero=await collect((s,p,r)=>s==='usage'?{summary:{...r.summary,total_amount:'0',total_seconds:0,record_count:0}}:r)
  assert.equal(zero.observations.find(r=>r.metricId==='aircloud.daily_cost')?.value,'0')
  for(const balance of [{...sample.balance.balance,as_of:'2030-01-01T00:00:00Z'},{...sample.balance.balance,balance:'200'}]){
    const page=await collect((s,p,r)=>s==='balance'?{balance}:r)
    assert.ok(!page.observations.some(r=>r.metricId==='aircloud.available_balance'))
  }
  const ops:string[]=[]
  const history=await collectProviderHistory('aircloud',credentials,'2026-11-30',asOf,fetcher((s,p,r)=>{ops.push(s);return r}))
  assert.deepEqual(ops.sort(),['balance','export','usage'])
  assert.equal(history.observations.length,9)
  assert.ok(history.observations.every(r=>r.periodStart===start && r.periodEnd===end))
  assert.equal(history.observations.find(r=>r.metricId==='aircloud.daily_inference_spend')?.resourceId,
    'account/'+account+'/project/'+id+'/model/test%2Fmodel')
})
test('Aircloud confines the key to reviewed paths, offset bounds and complete successful responses',async()=>{
  const manifest=findProvider('aircloud')!
  for(const path of ['/v1/billing/topup','/v1/accounts','/v1/inference/usage/export?group_by=user']){
    assert.throws(()=>createProviderHttp(manifest,{path,auth:'bearer'},credentials,()=>assert.fail('network'),undefined,asOf),{code:'invalid_manifest'})
  }
  const http=createProviderHttp(manifest,{path:'/v1/billing/invoices?account_id={billingAccountUuid}&limit=50',auth:'bearer',pageParameter:'offset'},
    credentials,()=>assert.fail('network'),undefined,asOf)
  for(const cursor of [-1,1,200,'https://untrusted.example']) await assert.rejects(http.get(cursor),{code:'unsupported_cursor'})
  const page=await collect((s,p,r)=>s==='invoices'?Response.json(r,{headers:{link:'<https://untrusted.example>; rel="last next"'}}):r)
  assert.ok(!page.observations.some(o=>o.metricId==='aircloud.invoice_total_due'))
})
test('Aircloud ties the rolling inference day to the collection hour and the receipt time',async()=>{
  const requested='2026-12-01T08:59:59.999Z',received='2026-12-01T09:00:01.750Z'
  for(const [since,until,valid] of [
    ['2026-11-30T08:00:00Z','2026-12-01T08:00:00Z',true],
    ['2026-11-30T09:00:01.123456Z','2026-12-01T09:00:01.123456Z',true],
    ['2021-11-30T09:00:00Z','2021-12-01T09:00:00Z',false],
    ['2026-11-30T07:59:59Z','2026-12-01T07:59:59Z',false],
    ['2026-11-30T09:00:01.750001Z','2026-12-01T09:00:01.750001Z',false]
  ] as const){
    const page=await collectProviderPage('aircloud',credentials,requested,undefined,
      fetcher((s,p,r)=>s==='summary'?{usage:{...r.usage,since,until}}:r),()=>received)
    const source=page.sources?.find(r=>r.id==='aircloud-inference-detail')
    assert.equal(source?.status,valid?'available':'unavailable')
    assert.equal(page.observations.some(r=>r.metricId==='aircloud.inference_requests'),valid)
    assert.ok(page.observations.some(r=>r.metricId==='aircloud.daily_cost'))
  }
})
