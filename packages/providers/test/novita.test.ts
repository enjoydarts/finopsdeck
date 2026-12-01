import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory,discoverConnectionCapabilities} from '../src/index.ts'

const now = '2026-12-01T12:00:00.000Z'
const from = '1793491200', through = '1796083199'
const base = '/openapi/v1/'
const range = '&startTime='+from+'&endTime='+through
const bill = base+'billing/monthly/bill?startMonth=2026-11&page=1&pageSize=100'
const summary = base+'billing/bill/list?cycleType=Month&productCategory=summary'+range
const llm = base+'billing/bill/list?cycleType=Month&productCategory=llm'+range
const fixed = base+'billing/bill/monthly/list?startTime='+from+'&endTime='+through
const key = base+'billing/apikey/bill/list?cycleType=Month'+range
const tx = (page:number) => base+'bill/transaction?pageNo='+page+'&pageSize=100&status=success&transactionTimeStart='+from+'&transactionTimeEnd='+through
const quota = base+'user/quota/list'
const invoice = {userId:'user-1',billId:'bill-1',billingMonth:'2026-11',startTime:'1793462400',endTime:'1796054399',
  status:'paid',totalAmountDecimal:'1.234567890123',grossAmountDecimal:'1.334567890123',taxAmount:'10',precisionDiffDecimal:'0.000000000001'}
const entry = {userId:'user-1',startTime:from,endTime:through,billingMethod:1,amountDecimal:'1.000000000001'}
const transaction = {customerId:'user-1',serialNumber:'t1',transactionTime:from,transactionType:'consume',state:'success',transactionAmount:'-10001'}
const ordinary:Record<string,unknown> = {
  [base+'billing/balance/detail']:{availableBalance:'-1500',cashBalance:'0',creditLimit:'10000',pendingCharges:'2',outstandingInvoices:'35'},
  [bill]:{data:[invoice]},[summary]:{bills:[{...entry,category:'summary'}]},
  [llm]:{bills:[{...entry,category:'llm',productId:'model/one',billNum0:'500',billNum1:'7',billNum2:'0',billNum4:'9',requestCount:'2'}]},
  [key]:{bills:[{...entry,ownerID:'keyid-1',amount:'1000',requestCount:'1',apikeyName:'private-name',apikeyMask:'secret-mask',billNum0:'7'}]},
  [fixed]:{bills:[{...entry,billingMethod:3,productCategory:'gpu',tradeType:'refund',createTime:from,amount:'-534'}]},
  [tx(1)]:{data:[transaction],total:1},[quota]:{data:[{modal:'llm',quotaObject:'model/one',productType:'Public Endpoint',quotaType:'TPM',currentQuota:'9007199254740993',defaultQuota:'12'}],total:1}
}
const credentials = {apiKey:'test-novita'}
function fetcher(replace:Record<string,unknown> = {}):typeof fetch {
  const fixtures = {...ordinary,...replace}
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.novita.ai')
    assert.equal(init?.method,'GET')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer test-novita')
    assert.equal(headers.get('content-type'),'application/json')
    const path = url.pathname+url.search
    assert.ok(Object.hasOwn(fixtures,path),path)
    const value = fixtures[path]
    return value instanceof Response ? value : Response.json(value)
  }
}
const collect = (replace:Record<string,unknown>={}) => collectProviderPage('novita',credentials,now,undefined,fetcher(replace))
test('Novita keeps signed money, funding, native invoice periods and measured usage independent',async () => {
  const result = await collect()
  assert.equal(result.error,undefined)
  const points = result.observations
  const field = (id:string) => points.find(p=>p.metricId==='novita.'+id)
  assert.equal(field('available_balance')?.value,'-0.15')
  assert.equal(field('invoice_gross')?.value,'1.334567890123')
  assert.equal(field('invoice_gross')?.costEvidence?.billedCost,undefined)
  assert.equal(field('invoice_gross')?.resourceId,'invoice/bill-1')
  assert.equal(field('invoice_gross')?.periodStart,'2026-10-31T16:00:00.000Z')
  assert.equal(field('invoice_gross')?.periodEnd,'2026-11-30T16:00:00.000Z')
  assert.equal(field('invoice_gross')?.reportedDate,'2026-11-01')
  assert.equal(field('invoice_gross')?.costEvidence?.billingAccountId,'user-1')
  assert.equal(field('invoice_precision_difference')?.value,'0.000000000001')
  assert.equal(field('invoice_payable')?.costEvidence,undefined)
  assert.equal(field('monthly_payg_amount')?.value,'1.000000000001')
  assert.equal(field('monthly_llm_input_tokens')?.value,'500')
  assert.equal(field('monthly_llm_cache_read_tokens')?.value,'0')
  assert.equal(field('monthly_fixed_amount')?.value,'-0.0534')
  assert.equal(field('monthly_key_amount')?.value,'0.1')
  assert.equal(field('monthly_transaction_consume')?.value,'-1.0001')
  assert.equal(field('tpm_limit')?.value,'9007199254740993')
  assert.deepEqual(points.filter(p=>p.kind==='cost').map(p=>p.metricId),['novita.invoice_gross'])
  assert.doesNotMatch(JSON.stringify(result),/private-name|secret-mask/)
})
test('Novita revisions keep the document identity and explicit voids carry the account owner',async () => {
  const voided = {...invoice,status:'voided'}
  const result = await collectProviderHistory('novita',credentials,'2026-11-30',now,fetcher({[bill]:{data:[voided]}}))
  assert.deepEqual(result.withdrawnCosts?.map(({metricId,resourceId,billingAccountId})=>({metricId,resourceId,billingAccountId})),
    [{metricId:'novita.invoice_gross',resourceId:'invoice/bill-1',billingAccountId:'user-1'}])
  assert.equal(result.withdrawnCosts?.[0]?.observedAt,now)
  const corrected = await collect({[bill]:{data:[{...invoice,grossAmountDecimal:'-0.000000000001',totalAmountDecimal:'-0.000000000001'}]}})
  assert.equal(corrected.observations.find(p=>p.kind==='cost')?.value,'-0.000000000001')
  assert.equal(corrected.observations.find(p=>p.kind==='cost')?.costEvidence?.billedCost,'-0.000000000001')
  const explicitZero = await collect({[bill]:{data:[{...invoice,grossAmountDecimal:'0',totalAmountDecimal:'0'}]}})
  assert.equal(explicitZero.observations.find(p=>p.kind==='cost')?.costEvidence?.billedCost,'0')
  for (const rows of [[invoice,voided],[invoice,{...voided,userId:'other',billId:'v2'}]]) {
    const broken = await collect({[bill]:{data:rows}})
    assert.equal(broken.error,'invalid_response')
    assert.ok(!broken.observations.some(p=>p.kind==='cost'))
    assert.equal(broken.withdrawnCosts?.length ?? 0,0)
  }
})
test('Novita refuses incomplete, duplicated or out-of-window reports while keeping independent sources',async () => {
  const more = Array.from({length:100},(_,i)=>({...transaction,serialNumber:'s'+i}))
  for (const replace of [
    {[tx(1)]:{data:more,total:401}}, {[tx(1)]:{data:more,total:101},[tx(2)]:{data:[more[0]],total:101}},
    {[llm]:{bills:[{...entry,category:'gpu',productId:'m',billNum0:'3'}]}},
    {[summary]:{bills:[{...entry,category:'summary',startTime:'1'}]}},
    {[quota]:{data:[],total:1}}
  ]) {
    const result = await collect(replace)
    assert.equal(result.error,'invalid_response')
    assert.ok(result.observations.some(p=>p.metricId==='novita.invoice_gross'))
  }
})
test('Novita excludes partial HTTP responses and issued invoices with missing documented totals from refresh',async () => {
  for (const payload of [Response.json({data:[invoice]},{status:206}),
    {data:[{...invoice,grossAmountDecimal:null}]},{data:[{...invoice,totalAmountDecimal:null}]}
  ]) {
    const page = await collect({[bill]:payload})
    assert.equal(page.sources?.find(s=>s.id==='novita-invoice')?.error,'invalid_response')
    assert.ok(!page.observations.some(p=>p.metricId.startsWith('novita.invoice_')))
    assert.ok(!page.refreshMetricIds?.includes('novita.invoice_gross'))
  }
  const page = await collect({[summary]:Response.json(ordinary[summary],{status:206})})
  assert.equal(page.sources?.find(s=>s.id==='novita-payg')?.error,'invalid_response')
  assert.ok(!page.observations.some(p=>p.metricId==='novita.monthly_payg_amount'))
  assert.ok(page.observations.some(p=>p.metricId==='novita.invoice_gross'))
})
test('Novita preserves legacy cents versus ten-thousandths and ignores unissued months',async () => {
  const legacy = {...invoice,grossAmountDecimal:null,grossAmount:'10023',taxAmount:'23',totalAmountDecimal:null,totalAmount:'1000000',cashPayAmount:'700500'}
  const page = await collect({[bill]:{data:[legacy,{...invoice,billingMonth:'2026-12',status:'pending'}]}})
  assert.equal(page.error,undefined)
  const invoicePoints = Object.fromEntries(page.observations.filter(p=>p.metricId.startsWith('novita.invoice_')).map(p=>[p.metricId,p.value]))
  assert.equal(invoicePoints['novita.invoice_gross'],'100.23')
  assert.equal(invoicePoints['novita.invoice_payable'],'100')
  assert.equal(invoicePoints['novita.invoice_cash_paid'],'70.05')
  assert.equal(invoicePoints['novita.invoice_tax'],'0.23')
  const pending = await collect({[bill]:{data:[{...invoice,status:'pending'}]}})
  assert.equal(pending.error,undefined)
  assert.ok(!pending.observations.some(p=>p.metricId.startsWith('novita.invoice_')))
  assert.equal(pending.withdrawnCosts,undefined)
  const fullPage = {data:[invoice,...Array.from({length:99},()=>({...invoice,billingMonth:'2026-12'}))]}
  const ambiguous = await collect({[bill]:fullPage})
  assert.equal(ambiguous.error,'invalid_response')
  assert.ok(!ambiguous.observations.some(p=>p.kind==='cost'))
})
test('Novita accepts complete wallet pagination and preserves sparse optional counts and account ownership',async () => {
  const first = Array.from({length:100},(_,i)=>({...transaction,serialNumber:'s'+i,transactionAmount:'1'}))
  const page = await collect({[tx(1)]:{data:first,total:101},[tx(2)]:{data:[{...transaction,serialNumber:'last',transactionAmount:'-1'}],total:101},
    [key]:{bills:[{...entry,ownerID:'keyid-1',amount:'10000',requestCount:'17'},{...entry,ownerID:'keyid-1',amount:'-9999'}]}})
  assert.equal(page.error,undefined)
  assert.equal(page.observations.find(p=>p.metricId==='novita.monthly_transaction_consume')?.value,'0.0099')
  assert.equal(page.observations.find(p=>p.metricId==='novita.monthly_key_amount')?.value,'0.0001')
  assert.ok(!page.observations.some(p=>p.metricId==='novita.monthly_key_requests'))
  const mixed = await collect({[tx(1)]:{total:2,data:[transaction,{...transaction,customerId:'other',serialNumber:'other-t'}]}})
  assert.equal(mixed.error,'invalid_response')
  assert.ok(!mixed.observations.some(p=>p.metricId.startsWith('novita.monthly_transaction_')))
})
test('Novita separates unavailable permissions, empty reports and throttling across sources',async () => {
  const denied = new Response(null,{status:403})
  const page = await collect({[quota]:denied,[llm]:{bills:[]},[key]:denied,[summary]:{bills:[]},
    [bill]:new Response(null,{status:429,headers:{'retry-after':'90'}})})
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  assert.deepEqual(page.sources?.find(s=>s.id==='novita-llm'),{id:'novita-llm',status:'no_data'})
  assert.deepEqual(page.sources?.find(s=>s.id==='novita-invoice'),{id:'novita-invoice',status:'unavailable',error:'rate_limited'})
  assert.ok(!page.refreshMetricIds?.includes('novita.invoice_gross'))
  assert.ok(page.refreshMetricIds?.includes('novita.monthly_llm_requests'))
  assert.equal(discoverConnectionCapabilities('novita',page).historicalUsage,'unknown')
})
test('Novita confines month history to closed month-end partitions and documented per-source floors',async () => {
  const calls:string[] = []
  const empty:typeof fetch = async input=>{
    const url=new URL(String(input))
    calls.push(url.pathname)
    if (url.pathname===base+'bill/transaction') return Response.json({data:[],total:0})
    return Response.json(url.pathname===base+'billing/monthly/bill' ? {data:[]} : {bills:[]})
  }
  const at=(date:string)=>collectProviderHistory('novita',credentials,date,now,empty)
  await at('2025-09-29')
  assert.deepEqual(calls,[])
  await at('2025-09-30')
  assert.ok(!calls.includes(base+'billing/monthly/bill'))
  assert.ok(!calls.includes(base+'billing/apikey/bill/list'))
  calls.length=0
  await at('2025-10-31')
  assert.ok(calls.includes(base+'billing/monthly/bill'))
  assert.ok(!calls.includes(base+'billing/apikey/bill/list'))
  calls.length=0
  await at('2026-01-31')
  assert.ok(calls.includes(base+'billing/apikey/bill/list'))
  assert.ok(!calls.includes(base+'user/quota/list'))
  assert.ok(!calls.includes(base+'billing/balance/detail'))
})
