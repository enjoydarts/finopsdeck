import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { collectProvider, collectProviderHistory, collectProviderPage, discoverConnectionCapabilities, findPlugin } from '../src/index.ts'
import { mapCostRecords } from '../src/cost-mapping.ts'

const asOf = '2026-11-29T11:00:00Z'
const start = '2026-11-28T00:00:00.000Z'
const end = '2026-11-29T00:00:00.000Z'
const vercelStart = '2026-11-28T08:00:00.000Z'
const vercelEnd = '2026-11-29T08:00:00.000Z'
const vercel = {apiKey:'synthetic-vercel',organizationId:'org_example'}
const vercelTeam = {apiKey:vercel.apiKey,teamId:'team_fixture'}
const directTeamCharge = {
  BillingAccountId:vercelTeam.teamId,SubAccountId:vercelTeam.teamId,BillingCurrency:'USD',
  ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,BilledCost:'-0.000000000000000123',EffectiveCost:'0',
  SkuId:'transfer',ConsumedQuantity:'-1.5',ConsumedUnit:'GB'
}
const sentry = {apiKey:'synthetic-sentry',organization:'example',projectId:'123456'}
const source = (file: string) => readFile(new URL('./fixtures/' + file,import.meta.url),'utf8')
const jsonl = (text: string, media = 'application/jsonl') => new Response(text,{headers:{'content-type':media}})

test('Vercel reads the standalone team FOCUS window once and identifies the payer on the account total', async () => {
  const calls: URL[] = []
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push(url)
    assert.equal(url.origin + url.pathname,'https://api.vercel.com/v1/billing/charges')
    assert.deepEqual(Object.fromEntries(url.searchParams),{teamId:vercelTeam.teamId,from:vercelStart,to:vercelEnd})
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic-vercel')
    return jsonl(JSON.stringify(directTeamCharge))
  }
  const current = await collectProviderPage('vercel',vercelTeam,asOf,undefined,fetcher)
  assert.equal(calls.length,1)
  assert.deepEqual(current.sources,[{id:'vercel_team_billing',status:'available'}])
  assert.deepEqual(current.observations.map(row => [row.metricId,row.resourceId,row.coverage,row.value]),[
    ['vercel.daily_billed_cost','team/team_fixture','account','-0.000000000000000123'],
    ['vercel.daily_effective_cost','team/team_fixture','account','0'],
    ['vercel.daily_consumed_quantity','team/team_fixture/transfer/GB','resource','-1.5']
  ])
  assert.deepEqual(current.observations[0]?.costEvidence,{
    vercelChargeKind:'adjustment',billingAccountId:'team_fixture',billedCost:'-0.000000000000000123',effectiveCost:'0',focusInputVersion:'1.3'
  })
  const observedAt = '2026-11-30T12:00:00.000Z'
  const historical = await collectProviderHistory('vercel',vercelTeam,'2026-11-28',observedAt,fetcher)
  assert.equal(calls.length,2)
  assert.deepEqual(historical.observations,current.observations.map(row => ({...row,observedAt})))
})

test('Vercel validates the entire FOCUS payer scope and rejects conflicting credentials before network', async () => {
  for (const credentials of [{apiKey:vercel.apiKey},{...vercel,teamId:vercelTeam.teamId},{...vercelTeam,teamId:'team_?orgId=org_example'},
    {...vercelTeam,teamId:'team_'+'x'.repeat(101)},{...vercel,organizationId:'org_fixture&teamId=team_fixture'},
    {...vercel,organizationId:'team_fixture'}]) {
    await assert.rejects(collectProvider('vercel',credentials,asOf,async () => assert.fail('credentials must fail before fetching')),
      {code:'invalid_credentials'})
  }
  await assert.rejects(collectProviderPage('vercel',vercelTeam,asOf,undefined,async () => new Response(null,{status:401})),{
    code:'unauthorized',sources:[{id:'vercel_team_billing',status:'unavailable',error:'unauthorized'}]
  });
  for (const [fields,code] of [
    [{BillingAccountId:'org_parent'},'invalid_response'],
    [{BillingAccountId:'org_parent',SubAccountId:'team_other'},'invalid_response'],
    [{BillingAccountId:undefined},'invalid_response'],
    [{SubAccountId:undefined},'invalid_response'],
    [{BillingAccountId:'unexpected'},'invalid_response'],
    [{BillingAccountId:'team_other'},'invalid_response'],
    [{SubAccountId:null},'invalid_response']
  ] as const) {
    const body = [directTeamCharge,{...directTeamCharge,...fields}].map(row => JSON.stringify(row)).join('\n')
    await assert.rejects(collectProvider('vercel',vercelTeam,asOf,async () => jsonl(body)),{code})
  }
  const duplicatePayer = '{"BillingAccountId":"org_parent",' + JSON.stringify(directTeamCharge).slice(1)
  await assert.rejects(collectProvider('vercel',vercelTeam,asOf,async () => jsonl(duplicatePayer)),{code:'invalid_response'})
  for (const BillingAccountId of ['org_other',null,undefined,'team_fixture']) {
    const body = JSON.stringify({...directTeamCharge,BillingAccountId})
    await assert.rejects(collectProvider('vercel',vercel,asOf,async () => jsonl(body)),{code:'invalid_response'})
  }
})

test('Vercel emits team scope-change evidence only for a complete report with one organization payer', async () => {
  const organizationCharge = {...directTeamCharge,BillingAccountId:'org_parent'}
  const report = (rows: unknown[]) => async () => jsonl(rows.map(row => JSON.stringify(row)).join('\n'))
  const confirmed = report([organizationCharge,organizationCharge])
  const detected = {
    observations:[],error:'vercel_organization_billed',
    sources:[{id:'vercel_team_billing',status:'unavailable',error:'vercel_organization_billed'}],
    teamBillingScopeChange:{
      teamResourceId:'team/team_fixture',periodStart:vercelStart,periodEnd:vercelEnd,observedAt:'2026-11-29T11:00:00.000Z'
    }
  }
  assert.deepEqual(await collectProviderPage('vercel',vercelTeam,asOf,undefined,confirmed),detected)
  const historicalRead = '2026-11-30T12:00:00.000Z'
  assert.deepEqual(await collectProviderHistory('vercel',vercelTeam,'2026-11-28',historicalRead,confirmed),{
    ...detected,teamBillingScopeChange:{...detected.teamBillingScopeChange,observedAt:historicalRead}
  })
  await assert.rejects(collectProvider('vercel',vercelTeam,asOf,confirmed),{code:'vercel_organization_billed'})
  for (const secondRow of [
    {...organizationCharge,BillingAccountId:'org_other'},
    {...organizationCharge,SubAccountId:'team_other'},
    {...organizationCharge,BilledCost:'broken'}
  ]) {
    await assert.rejects(collectProviderPage('vercel',vercelTeam,asOf,undefined,report([organizationCharge,secondRow])),
      {code:'invalid_response'})
  }
})

test('Vercel rejects a team export that advertises an unsupported continuation', async () => {
  for (const BillingAccountId of [vercelTeam.teamId,'org_parent']) {
    await assert.rejects(collectProviderPage('vercel',vercelTeam,asOf,undefined,async () => Response.json(
      {...directTeamCharge,BillingAccountId},
      {headers:{'content-type':'application/jsonl',link:'</v1/billing/charges?cursor=fixture>; rel="next"'}}
    )),{code:'invalid_response'})
  }
})

test('Vercel accepts only whole, final JSONL responses as billing receipts', async () => {
  const page = (body: string | null, headers: Record<string,string>) => collectProviderPage('vercel',vercel,asOf,undefined,
    async () => new Response(body,{headers:{'content-type':'application/jsonl',...headers}}))
  for (const [name,value] of [['x-next-cursor','another'],['x-next-page','2'],['x-has-more','true'],
    ['content-length','450'],['content-length','invalid']] as const) {
    await assert.rejects(page('',{[name]:value}),{code:'invalid_response'},name)
  }
  await assert.rejects(page(null,{'content-length':'450'}),{code:'invalid_response'})
  const row = JSON.stringify({...directTeamCharge,BillingAccountId:'org_example',ChargeDescription:'日本語'})
  const bytes = new TextEncoder().encode(row).byteLength
  await assert.rejects(page(row,{'content-length':String(bytes+1),'content-encoding':'identity'}),{code:'invalid_response'})
  assert.equal((await page(row,{'content-length':String(bytes)})).observations[0]?.value,'-0.000000000000000123')
  // Fetch exposes decoded bytes while Content-Length on a gzipped response describes its wire representation.
  assert.equal((await page(row,{'content-encoding':'gzip','content-length':'113'})).observations[0]?.value,'-0.000000000000000123')
  assert.ok((await page(null,{'content-length':'0','x-has-more':'false','x-next-page':''})).vercelEmptyBillingDay)
})

test('Vercel timestamps billing evidence when the complete response arrives without changing its reporting day', async () => {
  const received = '2026-11-30T08:01:02.345Z'
  const bytes = (payer: string) => new TextEncoder().encode(JSON.stringify({...directTeamCharge,BillingAccountId:payer}))
  for (const payer of [vercelTeam.teamId,'org_parent']) {
    let streamRead = false
    let stamps = 0
    const fetcher = async () => {
      streamRead = false
      return new Response(new ReadableStream({
        pull(controller) {
          streamRead = true
          controller.enqueue(bytes(payer))
          controller.close()
        }
      },{highWaterMark:0}),{headers:{'content-type':'application/jsonl'}})
    }
    const receivedAt = () => {
      assert.equal(streamRead,true)
      stamps++
      return received
    }
    for (const page of [
      await collectProviderPage('vercel',vercelTeam,asOf,undefined,fetcher,receivedAt),
      await collectProviderHistory('vercel',vercelTeam,'2026-11-28',asOf,fetcher,undefined,receivedAt)
    ]) {
      const evidence = page.teamBillingScopeChange ?? page.observations[0]
      assert.deepEqual([evidence?.periodStart,evidence?.periodEnd,evidence?.observedAt],[vercelStart,vercelEnd,received])
    }
    assert.equal(stamps,2)
  }
  const organization = await collectProviderPage('vercel',vercel,asOf,undefined,
    async () => jsonl(JSON.stringify({...directTeamCharge,BillingAccountId:vercel.organizationId})),
    () => received)
  assert.equal(organization.observations[0]?.observedAt,received)
})

test('Vercel team daily history distinguishes an ambiguous 404 from a verified empty export', async () => {
  const absent = async () => Response.json({error:{code:'vercel_organization_billed'}},{status:404})
  await assert.rejects(collectProvider('vercel',vercelTeam,asOf,absent),{code:'vercel_team_report_unavailable',httpStatus:404})
  const unavailable = await collectProviderHistory('vercel',vercelTeam,'2026-11-28',asOf,absent)
  assert.deepEqual(unavailable,{
    observations:[],error:'vercel_team_report_unavailable',
    sources:[{id:'vercel_team_billing',status:'unavailable',error:'vercel_team_report_unavailable'}]
  })
  const empty = await collectProviderHistory('vercel',vercelTeam,'2026-11-28',asOf,async () => jsonl(''))
  assert.deepEqual(empty,{observations:[],sources:[{id:'vercel_team_billing',status:'no_data'}],
    vercelEmptyBillingDay:{resourceId:'team/team_fixture',periodStart:vercelStart,periodEnd:vercelEnd,observedAt:'2026-11-29T11:00:00.000Z'}})
})

test('Vercel FOCUS 503 errors preserve the documented retry delay and classify billing rate limits', async () => {
  const milliseconds = Date.now() + 300_000
  const retryAt = Date.parse(new Date(milliseconds).toUTCString())
  for (const [providerCode,code] of [['billing_data_rate_limited','rate_limited'],['billingdata_unavailable','upstream_error']]) {
    await assert.rejects(collectProvider('vercel',vercel,asOf,async () => Response.json({error:{code:providerCode}},
      {status:503,headers:{'retry-after':new Date(milliseconds).toUTCString()}})),{code,retryAt,httpStatus:503})
  }
})

test('Vercel preserves exact signed list and contracted cost only for complete axes', async () => {
  for (const [credentials,BillingAccountId] of [[vercel,vercel.organizationId],[vercelTeam,vercelTeam.teamId]] as const) {
    const rows = [{...directTeamCharge,BillingAccountId,ListCost:'1.00000000000000002',ContractedCost:'0.3'},
      {...directTeamCharge,BillingAccountId,ListCost:'-1',ContractedCost:'-1'}]
    const collect = (data: unknown[]) => collectProvider('vercel',credentials,asOf,
      async () => jsonl(data.map(row => JSON.stringify(row)).join('\n')))
    const complete = await collect(rows)
    assert.equal(complete[0]?.costEvidence?.listCost,'0.00000000000000002')
    assert.equal(complete[0]?.costEvidence?.contractedCost,'-0.7')
    const partial = await collect([rows[0],{...rows[1],ListCost:null}])
    assert.equal(partial[0]?.costEvidence?.listCost,undefined)
    assert.equal(partial[0]?.costEvidence?.contractedCost,'-0.7')
  }
})

test('Vercel snapshots select the latest closed Pacific date before local midnight', async () => {
  const observedAt = '2026-11-29T07:59:59.999Z'
  const from = '2026-11-27T08:00:00.000Z'
  const to = '2026-11-28T08:00:00.000Z'
  const rows = await collectProvider('vercel',vercel,observedAt,async input => {
    assert.deepEqual(Object.fromEntries(new URL(String(input)).searchParams),{orgId:'org_example',from,to})
    return jsonl(JSON.stringify({BillingAccountId:vercel.organizationId,ChargePeriodStart:from,ChargePeriodEnd:to,BillingCurrency:'USD',BilledCost:0}))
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
      return jsonl(JSON.stringify({BillingAccountId:vercel.organizationId,ChargePeriodStart:from,ChargePeriodEnd:to,BillingCurrency:'USD',BilledCost:'2.5'}))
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
    costEvidence:{vercelChargeKind:'adjustment',billedCost:'16.900000000000000123',billingAccountId:'org_example',focusInputVersion:'1.3',
      vercelBreakdown:{productUsage:[],products:[{id:'credits',label:'Credits',amount:'-2.1'},
        {id:'functions',label:'Functions',amount:'19.000000000000000123'}]}}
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

const breakdownCharge = {
  BillingAccountId:vercel.organizationId,ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,BillingCurrency:'USD',
  BilledCost:'2',SkuId:'data/GB',ServiceName:'Data Transfer',SubAccountId:'team_alpha',SubAccountName:'Alpha'
}
const collectBreakdown = (rows: unknown[]) => collectProvider('vercel',vercel,asOf,
  async () => jsonl(rows.map(row => JSON.stringify(row)).join('\n')))

test('Vercel groups native billed amounts by stable SKU and team and records only explicitly unallocated charges', async () => {
  const rows = [{...breakdownCharge,BilledCost:'9007199254740993.000000000000000001'},
    {...breakdownCharge,BilledCost:'-9007199254740993'},
    {...breakdownCharge,SkuId:'data GB',SubAccountId:'team_beta',BilledCost:'0'},
    {...breakdownCharge,SkuId:'subscription',ServiceName:'Base fee',SubAccountId:null,SubAccountName:null,BilledCost:'-2.1'}]
  for (const entries of [rows,rows.toReversed()]) {
    const [total] = await collectBreakdown(entries)
    assert.equal(total?.value,'-2.099999999999999999')
    assert.deepEqual(total?.costEvidence?.vercelBreakdown,{
      productUsage:[],products:[{id:'data GB',label:'Data Transfer',amount:'0'},
        {id:'data/GB',label:'Data Transfer',amount:'0.000000000000000001'},
        {id:'subscription',label:'Base fee',amount:'-2.1'}],
      teams:[{id:'team_alpha',label:'Alpha',amount:'0.000000000000000001'},{id:'team_beta',label:'Alpha',amount:'0'}],
      teamUnallocated:'-2.1'
    })
  }
  const [unallocated] = await collectBreakdown([{...breakdownCharge,SubAccountId:null,SubAccountName:null}])
  assert.deepEqual(unallocated?.costEvidence?.vercelBreakdown?.teams,[])
  assert.equal(unallocated?.costEvidence?.vercelBreakdown?.teamUnallocated,'2')
  const [direct] = await collectProvider('vercel',vercelTeam,asOf,async () => jsonl(JSON.stringify(
    {...breakdownCharge,BillingAccountId:vercelTeam.teamId,SubAccountId:vercelTeam.teamId})))
  assert.deepEqual(direct?.costEvidence?.vercelBreakdown?.teams,[{id:vercelTeam.teamId,label:'Alpha',amount:'2'}])
  assert.equal(direct?.costEvidence?.vercelBreakdown?.teamUnallocated,'0')
})

test('Vercel withholds each malformed or conflicting breakdown independently while retaining actual costs', async () => {
  const product = {id:breakdownCharge.SkuId,label:breakdownCharge.ServiceName,amount:'4'}
  const team = {id:breakdownCharge.SubAccountId,label:breakdownCharge.SubAccountName,amount:'4'}
  for (const patch of [{SkuId:undefined},{SkuId:5},{SkuId:' '},{SkuId:'bad\u0000id'},
    {ServiceName:undefined},{ServiceName:'Other'},{ServiceName:'too long '.repeat(40)},{ServiceName:'\ud800'}]) {
    const [total] = await collectBreakdown([breakdownCharge,{...breakdownCharge,...patch}])
    assert.equal(total?.value,'4')
    assert.deepEqual(total?.costEvidence?.vercelBreakdown,{teams:[team],teamUnallocated:'0'})
  }
  for (const patch of [{SubAccountId:undefined},{SubAccountId:'org_other'},{SubAccountId:'team_bad?'},
    {SubAccountName:undefined},{SubAccountName:'Beta'},{SubAccountName:'Alpha\u2029Beta'}]) {
    const [total] = await collectBreakdown([breakdownCharge,{...breakdownCharge,...patch}])
    assert.equal(total?.value,'4')
    assert.deepEqual(total?.costEvidence?.vercelBreakdown,{products:[product],productUsage:[]})
  }
  const [total,quantity] = await collectBreakdown([{...breakdownCharge,ServiceName:null,SubAccountName:null,
    ConsumedQuantity:'5.25',ConsumedUnit:'GB'}])
  assert.equal(total?.costEvidence?.vercelBreakdown,undefined)
  assert.deepEqual([total?.value,quantity?.value],['2','5.25'])
})

const usageCharge = {...breakdownCharge,ChargeCategory:'Usage',ChargeClass:null,
  EffectiveCost:'2.25',ConsumedQuantity:'5',ConsumedUnit:'GB',PricingQuantity:'99',PricingUnit:'MIUs'}

test('Vercel keeps the billed observation, evidence and cost record aligned when the daily sum loses scale', async () => {
  const points = await collectBreakdown([
    {...usageCharge,BilledCost:'0.25',EffectiveCost:'0.25'},
    {...usageCharge,BilledCost:'0.75',EffectiveCost:'0.75'}
  ])
  const [total] = points
  const [record] = await mapCostRecords('vercel','connection',points)
  assert.equal(total?.value,'1')
  assert.equal(record?.billedCost,'1')
  assert.equal(total?.costEvidence?.billedCost,record.billedCost)
  assert.deepEqual(total.costEvidence?.vercelBreakdown,{
    products:[{id:usageCharge.SkuId,label:usageCharge.ServiceName,amount:'1'}],
    productUsage:[{id:usageCharge.SkuId,unit:'GB',quantity:'10',effectiveCost:'1'}],
    teams:[{id:usageCharge.SubAccountId,label:usageCharge.SubAccountName,amount:'1'}],teamUnallocated:'0'
  })
})

test('Vercel sums exact native usage and effective cost per SKU across team rows and preserves funded usage', async () => {
  const rows = [{...usageCharge,ConsumedQuantity:JSON.rawJSON('9007199254740993.000000000000000001'),EffectiveCost:JSON.rawJSON('2.000000000000000001')},
    {...usageCharge,BilledCost:'0',EffectiveCost:'0.000000000000000019',ConsumedQuantity:'0.125',SubAccountId:null},
    {...usageCharge,SkuId:'A',ConsumedQuantity:'0',BilledCost:'0',EffectiveCost:'0'}]
  for (const entries of [rows,rows.toReversed()]) {
    const points = await collectBreakdown(entries)
    const total = points[0]!
    assert.deepEqual(total.costEvidence?.vercelBreakdown?.productUsage,[
      {id:'A',unit:'GB',quantity:'0',effectiveCost:'0'},
      {id:'data/GB',unit:'GB',quantity:'9007199254740993.125000000000000001',effectiveCost:'2.00000000000000002'}])
    assert.equal(total.value,'2')
    assert.deepEqual(total.costEvidence?.vercelBreakdown?.teams,[{id:'team_alpha',label:'Alpha',amount:'2'}])
    assert.equal(points.find(p=>p.metricId==='vercel.daily_pricing_quantity' && p.resourceId.endsWith('/data%2FGB/MIUs'))?.value,'198')
  }
})

test('Vercel withholds usage evidence for an entire SKU with a non-comparable row and preserves sibling SKUs', async () => {
  const sibling = {...usageCharge,SkuId:'other'}
  for (const patch of [{ConsumedUnit:'bytes'},{ConsumedUnit:null,ConsumedQuantity:null},{ConsumedQuantity:'-0.1'},
    {ConsumedQuantity:'0'}, {ConsumedQuantity:'0',BilledCost:'0',EffectiveCost:'0.1'},
    {ChargeCategory:'Purchase'},{ChargeCategory:'Adjustment'},{ChargeClass:'Correction'},{ChargeClass:undefined},
    {BilledCost:'-1'},{EffectiveCost:null},{EffectiveCost:'1.999999999999999999'}]) {
    const [total] = await collectBreakdown([usageCharge,{...usageCharge,...patch},usageCharge,sibling])
    assert.deepEqual(total?.costEvidence?.vercelBreakdown?.productUsage,[
      {id:'other',unit:'GB',quantity:'5',effectiveCost:'2.25'}],JSON.stringify(patch))
    assert.equal(total?.costEvidence?.vercelBreakdown?.products?.length,2)
  }
})

test('Vercel excludes monetary and malformed consumed units while retaining the original quantity metrics', async () => {
  for (const unit of ['USD','eur','USD/GB','USD (gross)','USD per month','eUr per hour','GB_USD',
    'MIU','MIUs','MIU/GB','MIU (gross)','MIU per month','mius_per_GB','Managed Infrastructure Units',
    'managed-infrastructure-unit per GB','credits','$',' GB','x'.repeat(257)]) {
    const [total,,consumed] = await collectBreakdown([{...usageCharge,ConsumedUnit:unit}])
    assert.deepEqual(total?.costEvidence?.vercelBreakdown?.productUsage,[],unit)
    assert.deepEqual([consumed?.metricId,consumed?.value],['vercel.daily_consumed_quantity','5'])
  }
  for (const unit of ['GB-hours','GB-Months','CPU seconds','milliunits','neurons']) {
    const [total] = await collectBreakdown([{...usageCharge,ConsumedUnit:unit}])
    assert.deepEqual(total?.costEvidence?.vercelBreakdown?.productUsage,[
      {id:usageCharge.SkuId,unit,quantity:'5',effectiveCost:'2.25'}],unit)
  }
})

test('Vercel enforces daily group counts and UTF-8 byte budgets on each breakdown independently', async () => {
  const rows = Array.from({length:129},(_,i) => ({...usageCharge,SkuId:'sku'+i}))
  const atLimit = await collectBreakdown(rows.slice(0,128))
  assert.equal(atLimit[0]?.costEvidence?.vercelBreakdown?.products?.length,128)
  assert.equal(atLimit[0]?.costEvidence?.vercelBreakdown?.productUsage?.length,128)
  const [excessProducts] = await collectBreakdown(rows)
  assert.equal(excessProducts?.costEvidence?.vercelBreakdown?.productUsage,undefined)
  assert.equal(excessProducts?.costEvidence?.vercelBreakdown?.products,undefined)
  assert.deepEqual(excessProducts?.costEvidence?.vercelBreakdown?.teams,[{id:'team_alpha',label:'Alpha',amount:'258'}])
  const [excessUsageBytes] = await collectBreakdown(rows.slice(0,50).map(row => ({...row,ConsumedUnit:'日'.repeat(128)})))
  assert.equal(excessUsageBytes?.costEvidence?.vercelBreakdown?.products?.length,50)
  assert.equal(excessUsageBytes?.costEvidence?.vercelBreakdown?.productUsage,undefined)
  const [excessTeamBytes] = await collectBreakdown(rows.slice(0,50).map((row,i) => ({
    ...row,SubAccountId:'team_'+i,SubAccountName:'日'.repeat(128)})))
  assert.equal(excessTeamBytes?.value,'100')
  assert.equal(excessTeamBytes?.costEvidence?.vercelBreakdown?.products?.length,50)
  assert.equal(excessTeamBytes?.costEvidence?.vercelBreakdown?.teams,undefined)
  assert.equal(excessTeamBytes?.costEvidence?.vercelBreakdown?.teamUnallocated,undefined)
})

test('Vercel separates billed and effective dollars and retains native quantities per SKU and unit', async () => {
  const charge = {BillingAccountId:vercel.organizationId,BillingCurrency:'USD',ChargeCategory:'Usage',ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,SkuId:'transfer',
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

test('Vercel classifies the complete daily BilledCost from every contributing FOCUS row', async () => {
  const base = {...directTeamCharge,BilledCost:'0',ChargeCategory:'Usage',ChargeClass:null}
  for (const [patch,amount,kind] of [
    [{},'0','usage'],
    [{BilledCost:'5'},'5','usage'],
    [{ChargeClass:'Correction',BilledCost:'5'},'5','adjustment'],
    [{ChargeCategory:'Credit',BilledCost:'5'},'5','adjustment'],
    [{ChargeCategory:'Adjustment',ChargeClass:undefined},'0','adjustment'],
    [{ChargeCategory:'Purchase'},'0','non_usage'],
    [{ChargeCategory:'Tax'},'0','non_usage'],
    [{ChargeCategory:'Discount'},'0','unclassified'],
    [{ChargeCategory:undefined},'0','unclassified'],
    [{ChargeClass:undefined},'0','unclassified'],
    [{ChargeClass:'null'},'0','unclassified'],
    [{ChargeClass:'Future'},'0','unclassified']
  ] as const) {
    const rows = await collectProvider('vercel',vercelTeam,asOf,async()=>jsonl(
      [base,{...base,...patch}].map(row=>JSON.stringify(row)).join('\n')))
    assert.deepEqual([rows[0]?.value,rows[0]?.costEvidence?.vercelChargeKind],[amount,kind],JSON.stringify(patch))
  }
  const mixed = [{...base,BilledCost:'-1'}, {...base,ChargeClass:undefined,BilledCost:'4'}]
  for (const rows of [mixed,[...mixed].reverse()]) {
    const [total] = await collectProvider('vercel',vercelTeam,asOf,async()=>jsonl(rows.map(row=>JSON.stringify(row)).join('\n')))
    assert.deepEqual([total?.value,total?.costEvidence?.vercelChargeKind],['3','adjustment'])
  }
})

test('Vercel rejects a malformed charge anywhere in a daily report', async () => {
  const base = {BillingAccountId:vercel.organizationId,ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,BilledCost:2,BillingCurrency:'USD',SkuId:'transfer',
    ConsumedQuantity:9,ConsumedUnit:'GB',PricingQuantity:0.09,PricingUnit:'100 GB'}
  for (const patch of [{ConsumedQuantity:null},{PricingQuantity:null},{ConsumedUnit:null},{PricingUnit:null},
    {BillingCurrency:'EUR'},{BilledCost:null},{ChargePeriodStart:start,ChargePeriodEnd:end},
    {ChargePeriodEnd:'2026-11-30T08:00:00Z'},{ChargePeriodEnd:'2026-11-29T08:00:00.000001Z'}]) {
    const body = [base,{...base,...patch}].map(row=>JSON.stringify(row)).join('\n')
    await assert.rejects(collectProvider('vercel',vercel,asOf,async()=>jsonl(body)),{code:'invalid_response'})
  }
})

test('Vercel retains signed FOCUS quantities when a correction exceeds same-day usage', async () => {
  const usage = {BillingAccountId:vercel.organizationId,ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,BilledCost:'1',BillingCurrency:'USD',SkuId:'transfer',
    ChargeCategory:'Usage',ConsumedQuantity:'2.1',ConsumedUnit:'GB',PricingQuantity:'0.021',PricingUnit:'100 GB'}
  const correction = {...usage,ChargeClass:'Correction',BilledCost:'-1.25',ConsumedQuantity:'-3.5',PricingQuantity:'-0.035'}
  const body = [usage,correction].map(row=>JSON.stringify(row)).join('\n')
  const rows = await collectProvider('vercel',vercel,asOf,async()=>jsonl(body))
  assert.deepEqual(rows.map(r=>[r.metricId,r.value]),[
    ['vercel.daily_billed_cost','-0.25'],['vercel.daily_consumed_quantity','-1.4'],['vercel.daily_pricing_quantity','-0.014']
  ])
})

test('Vercel recognizes a subscription-only export as billing evidence', async () => {
  const subscription = {BillingAccountId:vercel.organizationId,ChargePeriodStart:vercelStart,ChargePeriodEnd:vercelEnd,BillingCurrency:'USD',ChargeCategory:'Purchase',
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
  const received = '2026-11-30T09:00:01.000Z'
  for (const page of [
    await collectProviderPage('vercel',vercel,asOf,undefined,async()=>jsonl(''),()=>received),
    await collectProviderHistory('vercel',vercel,'2026-11-28',asOf,async()=>jsonl(''),undefined,()=>received)
  ]) {
    assert.deepEqual(page.vercelEmptyBillingDay,{resourceId:'organization/org_example',
      periodStart:vercelStart,periodEnd:vercelEnd,observedAt:received})
  }
  const interrupted = () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('interrupted')) }
  }),{headers:{'content-type':'application/jsonl'}})
  await assert.rejects(collectProviderPage('vercel',vercel,asOf,undefined,async()=>interrupted(),
    ()=>assert.fail('an interrupted body cannot establish receipt')),{code:'invalid_response'})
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
