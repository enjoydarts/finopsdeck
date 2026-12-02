import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { collectProvider, collectProviderHistory, discoverConnectionCapabilities, findPlugin } from '../src/index.ts'
import { mapCostRecords } from '../src/cost-mapping.ts'

const asOf = '2026-11-29T11:00:00Z'
const start = '2026-11-28T00:00:00.000Z'
const end = '2026-11-29T00:00:00.000Z'
const vercelStart = '2026-11-28T08:00:00.000Z'
const vercelEnd = '2026-11-29T08:00:00.000Z'
const vercel = {apiKey:'synthetic-vercel',organizationId:'org_example'}
const sentry = {apiKey:'synthetic-sentry',organization:'example',projectId:'123456'}
const source = (file: string) => readFile(new URL('./fixtures/' + file,import.meta.url),'utf8')
const jsonl = (text: string, media = 'application/jsonl') => new Response(text,{headers:{'content-type':media}})

test('Vercel snapshots select the latest closed Pacific date before local midnight', async () => {
  const observedAt = '2026-11-29T07:59:59.999Z'
  const from = '2026-11-27T08:00:00.000Z'
  const to = '2026-11-28T08:00:00.000Z'
  const rows = await collectProvider('vercel',vercel,observedAt,async input => {
    assert.deepEqual(Object.fromEntries(new URL(String(input)).searchParams),{orgId:'org_example',from,to})
    return jsonl(JSON.stringify({ChargePeriodStart:from,ChargePeriodEnd:to,BillingCurrency:'USD',BilledCost:0}))
  })
  assert.deepEqual(rows.map(row=>[row.reportedDate,row.periodStart,row.periodEnd,row.observedAt,row.value]),
    [['2026-11-27',from,to,observedAt,'0']])
})

test('Vercel history preserves selected Pacific dates through both daylight saving transitions', async () => {
  for (const [date,from,to] of [
    ['2026-03-08','2026-03-08T08:00:00.000Z','2026-03-09T07:00:00.000Z'],
    ['2026-11-01','2026-11-01T07:00:00.000Z','2026-11-02T08:00:00.000Z']
  ] as const) {
    const beforeClose = new Date(Date.parse(to) - 1).toISOString()
    await assert.rejects(collectProviderHistory('vercel',vercel,date,beforeClose,async()=>assert.fail('Pacific day is still open')),
      {code:'invalid_timestamp'})
    const observedAt = '2026-12-01T04:20:00.000Z'
    const result = await collectProviderHistory('vercel',vercel,date,observedAt,async input => {
      assert.deepEqual(Object.fromEntries(new URL(String(input)).searchParams),{orgId:'org_example',from,to})
      return jsonl(JSON.stringify({ChargePeriodStart:from,ChargePeriodEnd:to,BillingCurrency:'USD',BilledCost:'2.5'}))
    })
    assert.deepEqual(result.observations.map(row=>[row.reportedDate,row.periodStart,row.periodEnd,row.observedAt,row.value]),
      [[date,from,to,observedAt,'2.5']])
  }
})

test('Vercel sums organization billed cost after reading the complete JSONL stream', async () => {
  const body = await source('vercel.jsonl')
  let calls = 0
  const rows = await collectProvider('vercel',vercel,asOf,async(input,init) => {
    calls++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,'https://api.vercel.com/v1/billing/charges')
    assert.deepEqual(Object.fromEntries(url.searchParams),{orgId:'org_example',from:vercelStart,to:vercelEnd})
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer synthetic-vercel')
    assert.equal(headers.get('accept'),'application/jsonl')
    return jsonl(body.replaceAll('\n','\r\n'))
  })
  assert.equal(calls,1)
  assert.equal(rows.length,1)
  assert.deepEqual(rows[0],{
    metricId:'vercel.daily_billed_cost',kind:'cost',unit:'money',value:'16.900000000000000123',currency:'USD',
    resourceId:'organization/org_example',observedAt:'2026-11-29T11:00:00.000Z',source:'api',quality:'actual',
    coverage:'account',completeness:'complete',reportedDate:'2026-11-28',periodStart:vercelStart,periodEnd:vercelEnd,
    costEvidence:{billedCost:'16.900000000000000123',billingAccountId:'org_example',focusInputVersion:'1.3'}
  })
  const [charge] = await mapCostRecords('vercel','connection',rows)
  assert.equal(charge?.sourceType,'native_focus')
  assert.equal(charge?.billedCost,'16.900000000000000123')
  assert.equal(charge?.chargePeriodStart,vercelStart)
  assert.equal(charge?.chargePeriodEnd,vercelEnd)
  assert.match(charge?.billingAccountKey ?? '',/^[0-9a-f]{64}$/)
  const wrongWindow = body.replace('2026-11-28','2026-11-27')
  for (const malformed of [body + '{"err":1}',body + '{',wrongWindow,body.replace('USD','invalid')]) {
    await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>jsonl(malformed)),{code:'invalid_response'})
  }
  await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>jsonl(body,'application/json')),{code:'invalid_response'})
  await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>jsonl(body.repeat(1000))),{code:'response_too_large'})
})

test('Vercel separates billed and effective dollars and retains native quantities per SKU and unit', async () => {
  const charge = {BillingCurrency:'USD',ChargeCategory:'Usage',ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,SkuId:'transfer',
    ConsumedUnit:'GB',PricingUnit:'100 GB',x_CostAttribution:'calibrated_estimate'}
  const lines = [
    {...charge,SubAccountId:'team_a',BilledCost:'0.125',EffectiveCost:'0.1',ConsumedQuantity:'9007199254740993',PricingQuantity:'0'},
    {...charge,SubAccountId:'team_b',BilledCost:'0.025',EffectiveCost:'0.05',ConsumedQuantity:'0.75',PricingQuantity:'0.01'},
    {...charge,SubAccountId:null,ChargeCategory:'Adjustment',BilledCost:'-0.15',EffectiveCost:'-0.10',ConsumedQuantity:null,
      ConsumedUnit:null,PricingQuantity:null,PricingUnit:null,x_CostAttribution:null},
    {...charge,SubAccountId:'team_a',BilledCost:'0',EffectiveCost:'0',ConsumedQuantity:'0',ConsumedUnit:'bytes',PricingQuantity:null,PricingUnit:null}
  ]
  const body = lines.map(row=>JSON.stringify(row)).join('\n')
  const page = await collectProviderHistory('vercel',vercel,'2026-11-28','2026-11-30T12:00:00Z',async input=>{
    assert.deepEqual(Object.fromEntries(new URL(String(input)).searchParams),{orgId:'org_example',from:vercelStart,to:vercelEnd})
    return jsonl(body)
  })
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.resourceId,row.value]),[
    ['vercel.daily_billed_cost','organization/org_example','0'],
    ['vercel.daily_effective_cost','organization/org_example','0.05'],
    ['vercel.daily_consumed_quantity','organization/org_example/transfer/GB','9007199254740993.75'],
    ['vercel.daily_consumed_quantity','organization/org_example/transfer/bytes','0'],
    ['vercel.daily_pricing_quantity','organization/org_example/transfer/100%20GB','0.01']
  ])
  assert.ok(page.observations.every(r=>r.reportedDate==='2026-11-28' && r.periodStart===vercelStart &&
    r.periodEnd===vercelEnd && r.observedAt==='2026-11-30T12:00:00.000Z'))
  const records = await mapCostRecords('vercel','connection',page.observations)
  assert.deepEqual(records.map(r=>[r.sourceType,r.billedCost,r.effectiveCost]),[['native_focus','0','0.05']])
  const missing = await collectProvider('vercel',vercel,asOf,async()=>jsonl(body.replace('"EffectiveCost":"-0.10"','"EffectiveCost":null')))
  assert.equal(missing.some(r=>r.metricId==='vercel.daily_effective_cost'),false)
  assert.equal((await mapCostRecords('vercel','connection',missing))[0]?.effectiveCost,null)
  await assert.rejects(collectProviderHistory('vercel',vercel,'2026-11-29',asOf,async()=>assert.fail()),{code:'invalid_timestamp'})
})

test('Vercel rejects a malformed charge anywhere in a daily report', async () => {
  const base = {ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,BilledCost:2,BillingCurrency:'USD',SkuId:'transfer',
    ConsumedQuantity:9,ConsumedUnit:'GB',PricingQuantity:0.09,PricingUnit:'100 GB'}
  for (const patch of [{ConsumedQuantity:null},{PricingQuantity:null},{ConsumedUnit:null},{PricingUnit:null},
    {BillingCurrency:'EUR'},{BilledCost:null},{ChargePeriodStart:start,ChargePeriodEnd:end},
    {ChargePeriodEnd:'2026-11-30T08:00:00Z'},{ChargePeriodEnd:'2026-11-29T08:00:00.000001Z'}]) {
    const body = [base,{...base,...patch}].map(row=>JSON.stringify(row)).join('\n')
    await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>jsonl(body)),{code:'invalid_response'})
  }
})

test('Vercel retains signed FOCUS quantities when a correction exceeds same-day usage', async () => {
  const usage = {ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,BilledCost:'1',BillingCurrency:'USD',SkuId:'transfer',
    ChargeCategory:'Usage',ConsumedQuantity:'2.1',ConsumedUnit:'GB',PricingQuantity:'0.021',PricingUnit:'100 GB'}
  const correction = {...usage,ChargeClass:'Correction',BilledCost:'-1.25',ConsumedQuantity:'-3.5',PricingQuantity:'-0.035'}
  const body = [usage,correction].map(row=>JSON.stringify(row)).join('\n')
  const rows = await collectProvider('vercel',vercel,asOf,async()=>jsonl(body))
  assert.deepEqual(rows.map(r=>[r.metricId,r.value]),[
    ['vercel.daily_billed_cost','-0.25'],['vercel.daily_consumed_quantity','-1.4'],['vercel.daily_pricing_quantity','-0.014']
  ])
})

test('Vercel recognizes a subscription-only export as billing evidence', async () => {
  const subscription = {ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,BillingCurrency:'USD',ChargeCategory:'Purchase',
    BilledCost:'5',EffectiveCost:'3',ConsumedQuantity:null,ConsumedUnit:null}
  const rows = await collectProvider('vercel',vercel,asOf,async()=>jsonl(JSON.stringify(subscription)))
  const evidence = discoverConnectionCapabilities('vercel',{observations:rows})
  assert.equal(evidence.billing,'supported')
  assert.equal(evidence.usage,'unknown')
  const discovery = await findPlugin('vercel')!.discover({now:asOf,resourceId:'organization/org_example',
    http:{get:async()=>({rows:[subscription]})}})
  assert.deepEqual(discovery.capabilities,['cost'])
})

test('Vercel distinguishes a completed empty export from a partial stream or HTTP failure', async () => {
  assert.deepEqual(await collectProvider('vercel',vercel,asOf,async()=>jsonl('')),[])
  const history = await collectProviderHistory('vercel',vercel,'2026-11-28',asOf,async()=>jsonl(''))
  assert.deepEqual(history.observations,[])
  const reset = Math.ceil(Date.now()/1000) + 300
  const body = await source('vercel.jsonl')
  for (const [status,code] of [[206,'invalid_response'],[400,'upstream_error'],[401,'unauthorized'],[403,'unauthorized'],
    [404,'upstream_error'],[410,'upstream_error'],[429,'rate_limited'],[500,'upstream_error'],[503,'upstream_error']] as const) {
    await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>new Response(body,{
      status,headers:{'content-type':'application/jsonl','x-ratelimit-reset':String(reset)}
    })),status===429 ? {code,retryAt:reset*1000} : {code})
  }
})

test('Sentry isolates attachment bytes by project, outcome and daily interval', async () => {
  const body = await source('sentry.json')
  let calls = 0
  const rows = await collectProvider('sentry',sentry,asOf,async(input,init) => {
    calls++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,'https://sentry.io/api/0/organizations/example/stats_v2/')
    assert.deepEqual(url.searchParams.getAll('groupBy'),['category','outcome'])
    if (url.searchParams.get('category') !== 'attachment' || url.searchParams.get('field') !== 'sum(quantity)') {
      return new Response(null,{status:403})
    }
    for (const [key,value] of Object.entries({field:'sum(quantity)',interval:'1d',category:'attachment',project:'123456',start,end})) {
      assert.equal(url.searchParams.get(key),value)
    }
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic-sentry')
    return new Response(body,{headers:{'content-type':'application/json'}})
  })
  assert.equal(calls,5)
  assert.deepEqual(rows.map(r=>[r.metricId,r.value]),[
    ['sentry.accepted_attachment_bytes','9007199254740993'],['sentry.rate_limited_attachment_bytes','0']
  ])
  for (const row of rows) {
    assert.equal(row.coverage,'resource')
    assert.equal(row.resourceId,'project/123456')
    assert.equal(row.unit,'bytes')
    assert.equal(row.periodStart,start)
    assert.equal(row.periodEnd,end)
  }
  const parsed = JSON.parse(body)
  const attachments = (input: RequestInfo | URL, payload: unknown) => {
    const query = new URL(String(input)).searchParams
    return query.get('category') === 'attachment' && query.get('field') === 'sum(quantity)'
      ? Response.json(payload) : new Response(null,{status:403})
  }
  const empty = await collectProvider('sentry',sentry,asOf,async()=>Response.json({...parsed,groups:[]}))
  assert.deepEqual(empty,[])
  for (const patch of [{end:start},{groups:[parsed.groups[0],parsed.groups[0]]},{intervals:[end]},
    {groups:[{by:{outcome:'accepted',category:'error'},series:{'sum(quantity)':[4]}}]}]) {
    await assert.rejects(collectProvider('sentry',sentry,asOf,async input=>attachments(input,{...parsed,...patch})),{code:'invalid_response'})
  }
  const inclusive = {...parsed,intervals:[start,end],groups:[
    {by:{category:'attachment',outcome:'accepted'},totals:{'sum(quantity)':87},series:{'sum(quantity)':[20,67]}}
  ]}
  const explicit = await collectProvider('sentry',sentry,asOf,async input=>attachments(input,inclusive))
  assert.deepEqual(explicit.map(r=>r.value),['20'])
  await assert.rejects(collectProvider('sentry',{...sentry,projectId:'-1'},asOf,async()=>assert.fail()),{code:'invalid_credentials'})
})
