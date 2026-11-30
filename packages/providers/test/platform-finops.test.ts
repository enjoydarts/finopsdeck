import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProvider, collectProviderHistory } from '../src/index.ts'

const asOf = '2026-11-30T15:00:00.000Z'
const apiKey = 'fixture-key'
const read = (value: unknown) => Response.json(value)

test('Neon queries all documented consumption dimensions and preserves fractional units', async () => {
  const points = await collectProvider('neon', {apiKey,organizationId:'org-example-456',projectId:'example-day-123'},asOf,async input => {
    const metrics = new URL(String(input)).searchParams.get('metrics')?.split(',')
    assert.equal(metrics?.length,20)
    assert.ok(metrics?.includes('ai_gateway_cache_creation_tokens'))
    return read({projects:[{project_id:'example-day-123',periods:[{consumption:[{
      timeframe_start:'2026-11-29T00:00:00Z',timeframe_end:'2026-11-30T00:00:00Z',
      metrics:[{metric_name:'root_branch_bytes_month',value:0.125},{metric_name:'functions_invocations',value:3}]
    }]}]}]})
  })
  assert.deepEqual(points.map(row => [row.metricId,row.value,row.unit]),[
    ['neon.root_branch_bytes_month','0.125','byte_months'],
    ['neon.functions_invocations','3','requests']
  ])
})

test('Upstash reads the documented cost and checks configured limits without exposing Redis credentials', async () => {
  const points = await collectProvider('upstash', {apiKey,email:'example@example.com',databaseId:'sample-redis'},asOf,async (input, init) => {
    const url = new URL(String(input))
    assert.equal(init?.method,'GET')
    if (url.pathname === '/v2/redis/database/sample-redis') {
      assert.equal(url.searchParams.get('credentials'),'hide')
      return read({database_id:'sample-redis',type:'free',db_request_limit:500000,db_daily_bandwidth_limit:1000000000,budget:360})
    }
    return read({daily_net_commands:12,total_monthly_billing:0.25,total_monthly_requests:124})
  })
  assert.deepEqual(points.filter(row => row.kind === 'limit' || row.kind === 'cost').map(row => [row.metricId,row.value,row.currency]).sort(),[
    ['upstash.daily_bandwidth_limit_bytes','1000000000',undefined],
    ['upstash.monthly_budget','360',undefined],
    ['upstash.monthly_cost','0.25',undefined],
    ['upstash.request_limit','500000',undefined]
  ])
})

test('bunny.net publishes balances, current expenses and service usage separately', async () => {
  const points = await collectProvider('bunny', {apiKey},asOf,async input => new URL(String(input)).pathname === '/billing'
    ? read({Balance:12.28,ThisMonthCharges:15.89,MonthlyChargesAiGateway:0.05,MonthlyAiGatewayInputTokens:{TotalUnits:128,MeasuringUnit:"Tokens"}})
    : read({TotalBandwidthUsed:1500,TotalRequestsServed:20,TotalOriginTraffic:800}))
  assert.deepEqual(points.map(row=>[row.metricId,row.value,row.kind,row.currency]).sort(),[
    ['bunny.account_balance','12.28','balance','USD'],
    ['bunny.daily_bandwidth_bytes','1500','period_total',undefined],
    ['bunny.daily_origin_traffic_bytes','800','period_total',undefined],
    ['bunny.daily_requests_served','20','period_total',undefined],
    ['bunny.monthly_ai_gateway_charges','0.05','cost','USD'],
    ['bunny.monthly_ai_gateway_input_tokens','128','period_total',undefined],
    ['bunny.monthly_charges','15.89','cost','USD']
  ])
})

test('Qdrant consumes billable metering at source precision and keeps account spend separate from cluster usage', async () => {
  const accountUuid = '86abe6a1-4671-4d24-86a8-c4bddda985b3'
  const clusterId = 'acd34433-f919-463b-9371-d91159d00db9'
  const points = await collectProvider('qdrant',{apiKey,accountUuid,clusterId},asOf,async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/meterings')) return read({items:[{year:2026,month:11,amountMillicents:'499900',currency:'USD'}]})
    if (url.pathname.includes('/monitoring/')) return read({cpu:[{timestamp:'2026-11-30T14:48:00Z',value:0.5}]})
    return new Response(null,{status:403})
  })
  assert.deepEqual(points.map(row=>[row.metricId,row.value,row.resourceId,row.coverage]).sort(),[
    ['qdrant.cluster_cpu_cores','0.5','cluster/' + clusterId,'resource'],
    ['qdrant.monthly_metered_cost','4.999','account/' + accountUuid,'account']
  ])
})

test('Neon Free project usage survives a history permission denial', async () => {
  const credentials = {apiKey,organizationId:'org-example-456',projectId:'example-day-123'}
  const points = await collectProvider('neon',credentials,asOf,async input => new URL(String(input)).pathname === '/api/v2/projects/example-day-123'
    ? read({project:{id:'example-day-123',branch_logical_size_limit_bytes:1073741824,synthetic_storage_size:2048,
      compute_time_seconds:90,data_transfer_bytes:0,consumption_period_start:'2026-11-01T00:00:00Z',
      consumption_period_end:'2026-12-01T00:00:00Z',settings:{quota:{active_time_seconds:0,compute_time_seconds:360000}}}})
    : new Response(null,{status:403}))
  assert.deepEqual(points.map(row=>[row.metricId,row.value,row.periodEnd]),[
    ['neon.current_synthetic_storage_bytes','2048',undefined],
    ['neon.branch_storage_limit_bytes','1073741824',undefined],
    ['neon.billing_period_data_transfer_bytes','0','2026-12-01T00:00:00.000Z'],
    ['neon.billing_period_compute_unit_seconds','90','2026-12-01T00:00:00.000Z'],
    ['neon.configured_compute_unit_seconds_limit','360000','2026-12-01T00:00:00.000Z']
  ])
})

test('fal historical expense uses complete billed events and keeps estimates separate', async () => {
  const page = await collectProviderHistory('fal',{apiKey},'2026-11-12',asOf,async input => {
    const url = new URL(String(input))
    assert.equal(url.searchParams.get('start'),'2026-11-12T00:00:00.000Z')
    assert.equal(url.searchParams.get('end'),'2026-11-13T00:00:00.000Z')
    if (url.pathname.endsWith('/usage')) return read({summary:[{currency:'USD',cost_total:3.25,cost_subtotal:3.5,cost_discount:0.25}],
      has_more:false,next_cursor:null})
    if (url.pathname.endsWith('/billing-events')) return read({billing_events:[{timestamp:'2026-11-12T15:02:00.000Z',
      cost_total:2.75,cost_subtotal:3,cost_discount:0.25}],has_more:false,next_cursor:null})
    return assert.fail('Unexpected endpoint')
  })
  assert.deepEqual(page.observations.filter(row=>row.metricId.endsWith('_usage_cost')).map(row=>[row.value,row.quality,row.observedAt]),[
    ['3.25','estimated',asOf],['2.75','actual',asOf]
  ])
})

test('Cloudinary history requests the selected date and attributes the report to the same environment', async () => {
  const credentials = {apiKey,cloudName:'fixture-cloud',keyId:'key-id'}
  const page = await collectProviderHistory('cloudinary',credentials,'2026-11-10',asOf,async input => {
    const url = new URL(String(input))
    assert.equal(url.pathname,'/v1_1/fixture-cloud/usage')
    assert.equal(url.searchParams.get('date'),'2026-11-10')
    return read({date_requested:'2026-11-10T00:00:00Z',credits:{usage:4.25,limit:25}})
  })
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.unit,row.resourceId,row.periodStart]),[
    ['cloudinary.credits_used','4.25','credits','environment/fixture-cloud','2026-11-10T00:00:00.000Z'],
    ['cloudinary.credit_limit','25','credits','environment/fixture-cloud','2026-11-10T00:00:00.000Z']
  ])
})

test('ElevenLabs legacy analytics collects per-product daily credits from the reported unit', async () => {
  const page = await collectProviderHistory('elevenlabs',{apiKey},'2026-11-25',asOf,async (input,init) => {
    const url = new URL(String(input))
    assert.equal(init?.method,'POST')
    const request = JSON.parse(String(init?.body))
    assert.equal(request.start_time,Date.parse('2026-11-25T00:00:00Z'))
    assert.equal(request.end_time,Date.parse('2026-11-26T00:00:00Z'))
    if (url.pathname === '/v1/workspace/analytics/usage') return new Response(null,{status:403})
    assert.equal(url.pathname,'/v1/workspace/analytics/query/usage-by-product-over-time')
    assert.deepEqual(request.group_by,['product_type'])
    return read({columns:['bucket','product_type','total_credits'],column_units:[null,null,'credits'],
      rows:[['2026-11-25T00:00:00Z','text_to_speech',4.5]]})
  })
  assert.deepEqual(page.observations.map(row => [row.metricId,row.value,row.resourceId]),[
    ['elevenlabs.daily_credits_used','4.5','product/text_to_speech']
  ])
})

test('Upstash rolling history selects the exact daily billing and request points', async () => {
  const page = await collectProviderHistory('upstash',{apiKey,email:'example@example.com',databaseId:'sample-redis'},'2026-11-28',asOf,async input => {
    assert.equal(new URL(String(input)).searchParams.get('period'),'7d')
    return read({dailybilling:[{x:'2026-11-28 18:00:00.123456789 +0000 UTC',y:1.25},{x:'2026-11-29 18:00:00 +0000 UTC',y:3.75}],
      dailyrequests:[{x:'2026-11-28 18:00:00 +0000 UTC',y:12}]})
  })
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.periodStart]),[
    ['upstash.previous_day_cost','1.25','2026-11-28T00:00:00.000Z'],
    ['upstash.previous_day_requests','12','2026-11-28T00:00:00.000Z']
  ])
})

test('Turso exposes written and read allowance from provider plans and keeps upcoming invoices estimated', async () => {
  const points = await collectProvider('turso',{apiKey,organization:'sample-org',databaseId:'sample-db'},asOf,async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/plans')) return read({plans:[{name:'starter',quotas:{rowsRead:1000,rowsWritten:200}}]})
    if (url.searchParams.get('type') === 'upcoming') return read({invoices:[{amount_due:'9.55'}]})
    if (url.searchParams.get('type') === 'issued') return read({invoices:[{invoice_number:'FI-1',amount_due:'5',paid_at:'2026-11-05T00:00:00Z'}]})
    if (url.pathname.endsWith('/organizations/sample-org/usage')) return read({organization:{usage:{rows_read:80}}})
    return read({database:{total:{rows_read:1,rows_written:0,bytes_synced:5}}})
  })
  assert.deepEqual(points.filter(row=>row.kind === 'limit' || row.kind === 'cost').map(row=>[row.metricId,row.value,row.quality,row.resourceId]),[
    ['turso.plan_rows_read_limit','1000','actual','organization/sample-org/plan/starter'],
    ['turso.plan_rows_written_limit','200','actual','organization/sample-org/plan/starter'],
    ['turso.issued_invoice_amount','5','actual','organization/sample-org/invoice/FI-1'],
    ['turso.upcoming_invoice_amount','9.55','estimated','organization/sample-org']
  ])
})

test('Algolia reports the billable search count only when both documented components can be measured', async () => {
  const credentials = {apiKey,applicationId:'FIXTUREAPP'}
  const bucket = Date.parse('2026-11-29T00:00:00Z')
  const rows = await collectProvider('algolia',credentials,asOf,async () => read({
    total_search_requests:[{t:bucket,v:100}],querysuggestions_total_search_requests:[{t:bucket,v:22}],records:[{t:bucket,v:350}]
  }))
  assert.deepEqual(rows.map(row=>[row.metricId,row.value]),[
    ['algolia.daily_search_requests','100'],['algolia.daily_records','350'],
    ['algolia.daily_query_suggestions_search_requests','22'],['algolia.daily_billed_search_requests','78']
  ])
  const incomplete = await collectProvider('algolia',credentials,asOf,async () => read({total_search_requests:[{t:bucket,v:100}]}))
  assert.deepEqual(incomplete.map(row=>row.metricId),['algolia.daily_search_requests'])
})

test('ElevenLabs preserves remaining included allowance and exact issued and projected charges', async () => {
  const rows = await collectProvider('elevenlabs',{apiKey},asOf,async input => new URL(String(input)).pathname === '/v1/user/subscription'
    ? read({character_count:135,character_limit:100,voice_slots_used:0,voice_limit:3,current_overage:{amount:'1.25',currency:'eur'},
      currency:'eur',open_invoices:[{amount_due_cents:1099}],next_invoice:{amount_due_cents:1999}})
    : new Response(null,{status:403}))
  assert.deepEqual(rows.filter(row=>row.kind === 'cost' || row.metricId === 'elevenlabs.characters_remaining').map(row=>[row.metricId,row.value,row.currency,row.quality]),[
    ['elevenlabs.characters_remaining','0',undefined,'actual'],
    ['elevenlabs.current_overage_cost','1.25','EUR','actual'],
    ['elevenlabs.next_invoice_amount','19.99','EUR','estimated'],
    ['elevenlabs.open_invoice_amount','10.99','EUR','actual']
  ])
})

test('Hetzner history publishes sampled peaks only for complete series in the selected UTC day', async () => {
  const credentials = {apiKey,serverId:'128241'}
  const day = Date.parse('2026-11-10T00:00:00Z') / 1000
  const samples = (base: string, peak: string) => Array.from({length:289},(_,index) =>
    [day + index * 300,index === 155 ? peak : index === 288 ? '999999999' : base])
  const page = await collectProviderHistory('hetzner',credentials,'2026-11-10',asOf,async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname,'https://api.hetzner.cloud/v1/servers/128241/metrics')
    assert.deepEqual(url.searchParams.getAll('type'),['cpu','disk','network'])
    assert.equal(url.searchParams.get('step'),'300')
    assert.equal(url.searchParams.get('start'),'2026-11-10T00:00:00.000Z')
    assert.equal(url.searchParams.get('end'),'2026-11-11T00:00:00.000Z')
    assert.equal(init?.method,'GET')
    return read({metrics:{
      start:'2026-11-10T00:00:00Z',end:'2026-11-11T00:00:00Z',step:300,
      time_series:{
        cpu:{values:samples('10','175.25')},
        'disk.0.iops.read':{values:samples('2','60.125')},
        'network.0.bandwidth.out':{values:samples('40','333.5')},
        'network.0.bandwidth.in':{values:samples('40','444.5').slice(1,288)}
      }
    }})
  })
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.unit,row.resourceId]),[
    ['hetzner.daily_sampled_peak_cpu','175.25','percent','server/128241'],
    ['hetzner.daily_sampled_peak_disk_read_operations','60.125','operations_per_second','server/128241'],
    ['hetzner.daily_sampled_peak_outbound_bandwidth','333.5','bytes_per_second','server/128241']
  ])
})
