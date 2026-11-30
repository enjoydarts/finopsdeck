import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderPage, providerHistoryCadence } from '../src/index.ts'
import { discoverConnectionCapabilities, findProviderContract } from '../src/provider-contract.ts'

const asOf = '2026-11-19T12:00:00.000Z'
const ledgerRoute = '/v2/billing/history?per_page=100'
const accountRoute = '/v2/account'
const bandwidthRoute = '/v2/account/bandwidth'
const account = {account:{balance:-5.12,pending_charges:0,last_payment_date:'2026-11-04 01:56:20',
  last_payment_amount:10,name:'Fixture User',email:'fixture@example.test',acls:['billing']}}
const window = {timestamp_start:'1793491200',timestamp_end:'1795086000',gb_in:0,gb_out:2,
  total_instance_hours:100,total_instance_count:1,instance_bandwidth_credits:1000,
  free_bandwidth_credits:2048,purchased_bandwidth_credits:0,overage:0,overage_unit_cost:0.01,overage_cost:0}
const bandwidth = {bandwidth:{
  previous_month:{...window,timestamp_start:'1790812800',timestamp_end:'1793491199',gb_out:7},
  current_month_to_date:window,
  current_month_projected:{...window,timestamp_end:'1796083199',gb_out:9}
}}
const currentInvoice = {id:123456,date:'2026-11-01T01:56:20+00:00',type:'invoice',
  description:'Invoice #123456',amount:7.12,balance:7.12}
const earlierInvoice = {id:123450,date:'2026-10-01T01:59:59+02:00',type:'invoice',
  description:'Invoice #123450',amount:0,balance:0}
const payment = {id:123457,date:'2026-11-04T01:56:20+00:00',type:'payment',description:'Payment',amount:10,balance:-2.88}
const credit = {id:123449,date:'2026-10-01T00:00:00+00:00',type:'credit',description:'Account Credit',amount:4,balance:-4}

function ledger(rows: unknown[],total = rows.length,next = '',prev = '') {
  return {billing_history:rows,meta:{total,links:{next,prev}}}
}

function collect(routes: Record<string,unknown>, requests: string[] = [], token = 'fixture-vultr-key', receivedAt?: () => string) {
  const reports: Record<string,unknown> = {[accountRoute]:account,[bandwidthRoute]:bandwidth,[ledgerRoute]:ledger([]), ...routes}
  return collectProviderPage('vultr',{apiKey:token},asOf,undefined,async (input,init) => {
    const url = new URL(String(input))
    const route = url.pathname + url.search
    requests.push(route)
    assert.equal(url.origin,'https://api.vultr.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.body,undefined)
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ' + token)
    assert.ok(Object.hasOwn(reports,route),route)
    const response = reports[route]
    return response instanceof Response ? response : Response.json(response)
  },receivedAt)
}

test('Vultr follows the ledger cursor and preserves account scope, invoice documents and measured GB', async () => {
  const calls: string[] = []
  const cursorRoute = ledgerRoute + '&cursor=Next%2B%2F%3D'
  const page = await collect({
    [ledgerRoute]:ledger([payment,currentInvoice],4,'Next+/='),
    [cursorRoute]:ledger([credit,earlierInvoice],4,'','Previous')
  },calls)
  assert.deepEqual(calls,[accountRoute,ledgerRoute,bandwidthRoute,cursorRoute])
  assert.deepEqual(page.sources,[{id:accountRoute,status:'available'},
    {id:'/v2/billing/history',status:'available'},{id:bandwidthRoute,status:'available'}])
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(({metricId,value,kind,unit,currency,resourceId,coverage}) =>
    [metricId,value,kind,unit,currency,resourceId,coverage]),[
    ['vultr.account_balance','-5.12','balance','money','USD','account','account'],
    ['vultr.pending_charges','0','gauge','money','USD','account','account'],
    ['vultr.invoice_total','7.12','cost','money','USD','invoice/123456','resource'],
    ['vultr.invoice_total','0','cost','money','USD','invoice/123450','resource'],
    ['vultr.current_month_inbound_gb','0','period_total','units',undefined,'account','account'],
    ['vultr.current_month_outbound_gb','2','period_total','units',undefined,'account','account'],
    ['vultr.instance_bandwidth_credits_gb','1000','limit','units',undefined,'account','account'],
    ['vultr.free_bandwidth_credits_gb','2048','limit','units',undefined,'account','account'],
    ['vultr.purchased_bandwidth_credits_gb','0','limit','units',undefined,'account','account']
  ])
  assert.equal(page.observations[1]?.quality,'estimated')
  assert.equal(page.observations[1]?.costEvidence,undefined)
  assert.deepEqual(page.observations.slice(2,4).map(({costEvidence,providerUpdatedAt,reportedDate,periodStart,periodEnd}) =>
    [costEvidence,providerUpdatedAt,reportedDate,periodStart,periodEnd]),[
    [{billedCost:'7.12'},'2026-11-01T01:56:20.000Z','2026-11-01',undefined,undefined],
    [{billedCost:'0'},'2026-09-30T23:59:59.000Z','2026-09-30',undefined,undefined]
  ])
  assert.deepEqual(page.observations.slice(4).map(({periodStart,periodEnd,providerUpdatedAt}) =>
    [periodStart,periodEnd,providerUpdatedAt]),Array.from({length:5},() =>
    ['2026-11-01T00:00:00.000Z','2026-11-19T11:00:00.000Z','2026-11-19T11:00:00.000Z']))
  assert.equal(providerHistoryCadence('vultr'),undefined)
  assert.equal(discoverConnectionCapabilities('vultr',page).resources,'unsupported')
})

test('Vultr publishes independent reported zeroes and identifies an empty ledger', async () => {
  const page = await collect({
    [accountRoute]:{account:{balance:0}},
    [bandwidthRoute]:{bandwidth:{current_month_to_date:{timestamp_start:'1793491200',timestamp_end:'1793491200',gb_out:0}}}
  })
  assert.equal(page.error,undefined)
  assert.deepEqual(page.sources,[{id:accountRoute,status:'available'},
    {id:'/v2/billing/history',status:'no_data'},{id:bandwidthRoute,status:'available'}])
  assert.deepEqual(page.observations.map(({metricId,value,resourceId,coverage,providerUpdatedAt,periodStart,periodEnd}) =>
    [metricId,value,resourceId,coverage,providerUpdatedAt,periodStart,periodEnd]),[
    ['vultr.account_balance','0','account','account',undefined,undefined,undefined],
    ['vultr.current_month_outbound_gb','0','account','account','2026-11-01T00:00:00.000Z',undefined,undefined]
  ])
})

test('Vultr archives the previous bandwidth cycle without replacing the current reading', async () => {
  for (const [closedAt,expectedTimestamp] of [
    ['1793491199','2026-10-31T23:59:59.000Z'], ['1793491200','2026-11-01T00:00:00.000Z']
  ]) {
    const page = await collect({[bandwidthRoute]:{bandwidth:{...bandwidth.bandwidth,
      previous_month:{...bandwidth.bandwidth.previous_month,timestamp_end:closedAt}}}})
    assert.equal(page.error,undefined)
    assert.deepEqual(page.historicalObservations?.map(({metricId,value,unit,coverage,periodStart,periodEnd,providerUpdatedAt}) =>
      [metricId,value,unit,coverage,periodStart,periodEnd,providerUpdatedAt]),[
      ['vultr.current_month_inbound_gb','0','units','account','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',expectedTimestamp],
      ['vultr.current_month_outbound_gb','7','units','account','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',expectedTimestamp],
      ['vultr.instance_bandwidth_credits_gb','1000','units','account','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',expectedTimestamp],
      ['vultr.free_bandwidth_credits_gb','2048','units','account','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',expectedTimestamp],
      ['vultr.purchased_bandwidth_credits_gb','0','units','account','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',expectedTimestamp]
    ])
    assert.deepEqual(page.observations.filter(row => row.metricId === 'vultr.current_month_outbound_gb')
      .map(({value,periodStart,periodEnd}) => [value,periodStart,periodEnd]),[
      ['2','2026-11-01T00:00:00.000Z','2026-11-19T11:00:00.000Z']
    ])
  }
})

test('Vultr omits unusable previous bandwidth cycles while preserving current transfer', async () => {
  const previous = bandwidth.bandwidth.previous_month
  for (const previousMonth of [undefined,{...previous,timestamp_end:'1793491201'},
    {...previous,timestamp_end:'1793491198'},{...previous,timestamp_start:'1793491199'},
    {...previous,gb_out:-1}]) {
    const page = await collect({[bandwidthRoute]:{bandwidth:{...bandwidth.bandwidth,previous_month:previousMonth}}})
    assert.equal(page.error,undefined)
    assert.equal(page.historicalObservations,undefined)
    assert.equal(page.observations.find(row => row.metricId === 'vultr.current_month_outbound_gb')?.value,'2')
  }
})

test('Vultr discards the ledger when a later page repeats an invoice or cursor or changes the count', async () => {
  for (const [total,secondPage] of [
    [2,ledger([currentInvoice],2)], [3,ledger([earlierInvoice],3,'Next')], [2,ledger([earlierInvoice],3)]
  ] as const) {
    const page = await collect({[ledgerRoute]:ledger([currentInvoice],total,'Next'),[ledgerRoute + '&cursor=Next']:secondPage})
    assert.equal(page.error,'invalid_response')
    assert.deepEqual(page.sources,[{id:accountRoute,status:'available'},
      {id:'/v2/billing/history',status:'unavailable',error:'invalid_response'},{id:bandwidthRoute,status:'available'}])
    assert.deepEqual(page.observations.map(row => row.metricId),['vultr.account_balance','vultr.pending_charges',
      'vultr.current_month_inbound_gb','vultr.current_month_outbound_gb','vultr.instance_bandwidth_credits_gb',
      'vultr.free_bandwidth_credits_gb','vultr.purchased_bandwidth_credits_gb'])
  }
})

test('Vultr rejects invalid ledger metadata and rows without emitting the first amount', async () => {
  const malformed = [
    {billing_history:[currentInvoice]},ledger([currentInvoice],2),ledger([currentInvoice],0),ledger([currentInvoice],1.5),
    ledger([currentInvoice],2,'invalid cursor'),ledger([currentInvoice],701,'Next'),
    ledger([{...currentInvoice,amount:undefined}]),ledger([{...currentInvoice,id:1.5}]),
    ledger([{...currentInvoice,date:'2026-11-19T12:00:01+00:00'}])
  ]
  for (const malformedPage of malformed) {
    const calls: string[] = []
    const page = await collect({[ledgerRoute]:malformedPage},calls)
    assert.deepEqual(calls,[accountRoute,ledgerRoute,bandwidthRoute])
    assert.equal(page.error,'invalid_response')
    assert.equal(page.observations.filter(row => row.metricId === 'vultr.invoice_total').length,0)
    assert.equal(page.observations.find(row => row.metricId === 'vultr.account_balance')?.value,'-5.12')
  }
})

test('Vultr bounds ledger reads even when short pages keep returning cursors', async () => {
  const calls: string[] = []
  const pages = Object.fromEntries(Array.from({length:7},(_,index) => [
    index === 0 ? ledgerRoute : ledgerRoute + '&cursor=Cursor' + index,
    ledger([{...currentInvoice,id:123456+index}],8,'Cursor' + (index+1))
  ]))
  const page = await collect(pages,calls)
  assert.deepEqual(calls.filter(route => route.startsWith(ledgerRoute)),[ledgerRoute,
    ...[1,2,3,4,5,6].map(index => ledgerRoute + '&cursor=Cursor' + index)])
  assert.equal(page.error,'invalid_response')
  assert.equal(page.observations.filter(row => row.metricId === 'vultr.invoice_total').length,0)
})

test('Vultr accepts a complete ledger at the seven-page and 700-row limits', async () => {
  const calls: string[] = []
  const pages = Object.fromEntries(Array.from({length:7},(_,index) => {
    const rows = Array.from({length:100},(_,row) => ({...payment,id:200000+100*index+row}))
    const last = index === 6
    if (last) rows[99] = currentInvoice
    return [index === 0 ? ledgerRoute : ledgerRoute + '&cursor=Cursor' + index,
      ledger(rows,700,last ? '' : 'Cursor' + (index+1))]
  }))
  const page = await collect(pages,calls)
  assert.equal(calls.length,9)
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.filter(row => row.metricId === 'vultr.invoice_total').map(({resourceId,value}) =>
    [resourceId,value]),[['invoice/123456','7.12']])
})

test('Vultr preserves the rate-limit deadline and withholds invoice rows after a 429', async () => {
  const page = await collect({
    [accountRoute]:Response.json({error:'Forbidden fixture'},{status:403}),
    [ledgerRoute]:ledger([currentInvoice],2,'Next'),
    [ledgerRoute + '&cursor=Next']:Response.json({error:'Rate limit fixture'},
      {status:429,headers:{'retry-after':'Thu, 19 Nov 2026 12:01:00 GMT'}})
  })
  assert.deepEqual(page.sources,[{id:accountRoute,status:'unavailable',error:'unauthorized'},
    {id:'/v2/billing/history',status:'unavailable',error:'rate_limited'},{id:bandwidthRoute,status:'available'}])
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,1795089660000)
  assert.deepEqual(page.observations.map(row => row.metricId),['vultr.current_month_inbound_gb','vultr.current_month_outbound_gb',
    'vultr.instance_bandwidth_credits_gb','vultr.free_bandwidth_credits_gb','vultr.purchased_bandwidth_credits_gb'])
})

test('Vultr rejects wrong-account credential responses without fabricating zeroes', async () => {
  const denied = () => Response.json({error:'Unauthorized fixture'},{status:401})
  await assert.rejects(collect({[accountRoute]:denied(),[bandwidthRoute]:denied(),[ledgerRoute]:denied()},[],'another-account-key'),
    {code:'unauthorized',httpStatus:401})
})

test('Vultr uses independent source outcomes for billing, balance, bandwidth and allowances', async () => {
  const denied = () => Response.json({error:'Forbidden fixture'},{status:403})
  const noInvoices = discoverConnectionCapabilities('vultr',await collect({[bandwidthRoute]:denied()}))
  assert.deepEqual(noInvoices,{billing:'supported',balance:'supported',usage:'permission_required',quotas:'permission_required',
    resources:'unsupported',historicalUsage:'unknown',pricing:'unknown',nativeFocus:'unknown'})

  const usageOnly = discoverConnectionCapabilities('vultr',await collect({
    [accountRoute]:{account:{pending_charges:1}},[ledgerRoute]:denied(),
    [bandwidthRoute]:{bandwidth:{current_month_to_date:{timestamp_start:window.timestamp_start,timestamp_end:window.timestamp_end,gb_in:0}}}
  }))
  assert.deepEqual(usageOnly,{billing:'permission_required',balance:'unknown',usage:'supported',quotas:'unknown',
    resources:'unsupported',historicalUsage:'unknown',pricing:'unknown',nativeFocus:'unknown'})
  assert.equal(findProviderContract('vultr')?.verification,'experimental')
  assert.equal(findProviderContract('vultr')?.capabilities.resources,'unsupported')
  assert.equal(findProviderContract('vultr')?.capabilities.nativeFocus,'unsupported')
})

test('Vultr validates bandwidth windows against receipt time and rejects incomplete or impossible windows', async () => {
  const latest = {bandwidth:{current_month_to_date:{...window,timestamp_end:'1795089601'}}}
  const page = await collect({[bandwidthRoute]:latest},[],undefined,() => '2026-11-19T12:00:02.000Z')
  const outbound = page.observations.find(row => row.metricId === 'vultr.current_month_outbound_gb')
  assert.equal(outbound?.observedAt,'2026-11-19T12:00:02.000Z')
  assert.equal(outbound?.periodEnd,'2026-11-19T12:00:01.000Z')
  for (const invalid of [latest,{bandwidth:{current_month_to_date:{...window,timestamp_end:undefined}}},
    {bandwidth:{current_month_to_date:{...window,timestamp_end:'1793491199'}}}]) {
    const invalidPage = await collect({[bandwidthRoute]:invalid})
    assert.equal(invalidPage.error,'invalid_response')
    assert.deepEqual(invalidPage.observations.map(row => row.metricId),['vultr.account_balance','vultr.pending_charges'])
  }
})
