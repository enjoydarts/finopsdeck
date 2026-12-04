import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectProviderHistory, collectProviderPage, discoverConnectionCapabilities, findProvider, providerHistoryFloor } from '../src/index.ts'
import { collectGitHubBilling } from '../github/collection.ts'
import { mapCostRecords } from '../src/cost-mapping.ts'

const asOf = '2026-12-01T02:00:00.000Z'
const credentials = {organization:'example-org',apiKey:'fixture-read-token'}
const timePeriod = {year:2026,month:11,day:30}
const report = (usageItems: unknown[]) => ({organization:'Example-Org',timePeriod,usageItems})
const budget = (id: string, budget_amount: number, prevent_further_usage = true) => ({id,budget_amount,
  budget_scope:'organization',budget_type:'SkuPricing',budget_product_skus:['actions_linux'],prevent_further_usage})
const reports = {
  ai: '/organizations/example-org/settings/billing/ai_credit/usage',
  summary: '/organizations/example-org/settings/billing/usage/summary',
  budgets: '/organizations/example-org/settings/billing/budgets'
}

function gitHubFetch(options: {ai?: Response; summary?: Response; budgetPage?: (page: number) => Response}, calls: URL[] = []): typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    calls.push(url)
    assert.equal(url.origin,'https://api.github.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer fixture-read-token')
    assert.equal(headers.get('x-github-api-version'),'2026-03-10')
    if (url.pathname === reports.ai) return options.ai ?? Response.json(report([]))
    if (url.pathname === reports.summary) return options.summary ?? Response.json(report([]))
    assert.equal(url.pathname,reports.budgets)
    return options.budgetPage?.(Number(url.searchParams.get('page'))) ?? Response.json({has_next_page:false,total_count:0,budgets:[]})
  }
}

function value(points: Awaited<ReturnType<typeof collectProviderPage>>['observations'], suffix: string) {
  return points.find(point => point.metricId === 'github.' + suffix)?.value
}

const received = '2026-12-01T02:00:17.381Z'
const action = {product:'Actions',sku:'actions_linux',unitType:'minutes'}
const appSummary = (summary: Response, id = '42') => collectGitHubBilling(findProvider('github')!,credentials,asOf,
  gitHubFetch({summary,ai:Response.json(report([{unitType:'credits',netAmount:1}])),
    budgetPage:() => Response.json({has_next_page:false,total_count:1,budgets:[budget('hard',2)]})}),'snapshot',() => received,id)

test('verified organization summary distinguishes a measured zero, a missing SKU amount and an empty day', async () => {
  for (const [rows,completeness,amount] of [
    [[{...action,netAmount:0}],'complete','0'],[[{...action,grossQuantity:4}],'partial',undefined],[[],'unknown',undefined]
  ] as const) {
    const page = await appSummary(Response.json(report([...rows])))
    assert.deepEqual(page.completedDailyCostWindow,{start:'2026-11-30',end:'2026-12-01',
      accountReceipt:{billingAccountId:'organization-id/42',observedAt:received,completeness}})
    assert.equal(value(page.observations,'daily_metered_cost'),amount)
    assert.equal(page.observations.find(o => o.metricId === 'github.hard_budget')?.resourceId,'organization/example-org/budget/hard')
    assert.equal(page.observations.find(o => o.metricId === 'github.daily_ai_credit_cost')?.resourceId,'organization/example-org')
  }
})

test('verified organization total preserves precise reported USD and its legacy payer across source key changes', async () => {
  const page = await appSummary(new Response('{"organization":"EXAMPLE-ORG","timePeriod":{"year":2026,"month":11,"day":30},"usageItems":[{"product":"Actions","sku":"linux","unitType":"minutes","netAmount":1.00000000000000001}]}',
    {headers:{'content-type':'application/json'}}))
  const total = page.observations.find(o => o.metricId === 'github.daily_metered_cost')!
  const sku = page.observations.find(o => o.metricId === 'github.daily_net_cost')!
  assert.deepEqual([total.resourceId,total.costEvidence?.billingAccountId,total.observedAt,sku.resourceId],
    ['organization-id/42','42',received,'organization-id/42/Actions/linux/minutes'])
  const [cost] = await mapCostRecords('github','app',page.observations)
  const [legacy] = await mapCostRecords('github','old-app',[{...total,resourceId:'organization/previous-login'}])
  assert.ok(legacy?.billingAccountKey)
  assert.deepEqual([cost!.sourceRecordKey,cost!.mappingVersion,cost!.sourceRef,cost!.billingAccountKey,cost!.reportedCost,
    cost!.billedCost,cost!.effectiveCost,cost!.listCost,cost!.contractedCost],
    ['["github.daily_metered_cost","organization-id/42","USD","2026-11-30T00:00:00.000Z","2026-12-01T00:00:00.000Z"]',
      'github/1','https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization',
      legacy.billingAccountKey,'1.00000000000000001',null,null,null,null])
  for (const invalid of [{costEvidence:{billingAccountId:'41'}},{costEvidence:{}},{currency:'EUR'},{coverage:'resource' as const},
    {periodEnd:'2026-12-01T00:01:00.000Z'},{quality:'estimated' as const},{completeness:'partial' as const}]) {
    assert.deepEqual(await mapCostRecords('github','app',[{...total,...invalid}]),[])
  }
})

test('invalid installation identifiers and unverified organization tokens cannot mint organization receipts', async () => {
  for (const id of ['', '0','01','user/42','9007199254740992']) {
    const page = await appSummary(Response.json(report([{...action,netAmount:2}])),id)
    assert.equal(page.completedDailyCostWindow,undefined)
    const total = page.observations.find(o => o.metricId === 'github.daily_metered_cost')!
    assert.equal(total.resourceId,'organization/example-org')
    assert.equal(total.costEvidence?.billingAccountId,undefined)
  }
  await assert.rejects(collectProviderPage('github',{...credentials,accountId:'42'},asOf,undefined,gitHubFetch({})),
    {code:'invalid_credentials'})
})

test('mismatched, foreign-currency and unavailable organization summaries have no receipt', async () => {
  const payload = report([{...action,netAmount:1}])
  for (const summary of [Response.json({...payload,organization:'foreign'}),Response.json({...payload,timePeriod:{...timePeriod,day:29}}),
    Response.json({...payload,currency:'EUR'}),Response.json(report([{...action,netAmount:1,currency:'EUR'}])),
    new Response(null,{status:403}),new Response(null,{status:503})]) {
    const page = await appSummary(summary)
    assert.equal(page.completedDailyCostWindow,undefined)
    assert.equal(value(page.observations,'daily_metered_cost'),undefined)
    assert.equal(page.sources?.find(s => s.id === 'usage_summary')?.status,'unavailable')
    assert.equal(value(page.observations,'daily_ai_credit_cost'),'1')
  }
})

test('organization metered spend sums exact distinct SKU net amounts independently of AI details', async () => {
  const ai = Response.json(report([{product:'Copilot',sku:'Copilot AI Credits',model:'Example',unitType:'credits',netAmount:1}]))
  const summary = new Response(`{"organization":"Example-Org","timePeriod":{"year":2026,"month":11,"day":30},"usageItems":[
    {"product":"Copilot","sku":"copilot_ai_credits","unitType":"credits","grossAmount":2,"discountAmount":1,"netAmount":1},
    {"product":"Actions","sku":"actions_linux","unitType":"minutes","grossQuantity":1.25,"netAmount":0.00000000000000001},
    {"product":"Packages","sku":"packages_storage","unitType":"GB-hours","netAmount":0}]}`, {headers:{'content-type':'application/json'}})
  const calls: URL[] = []
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({ai,summary},calls))
  assert.equal(value(page.observations,'daily_metered_cost'),'1.00000000000000001')
  assert.equal(value(page.observations,'daily_ai_credit_cost'),'1')
  assert.deepEqual(page.observations.filter(point => point.metricId === 'github.daily_net_cost').map(point => [point.resourceId,point.value]),[
    ['organization/example-org/Copilot/copilot_ai_credits/credits','1'],
    ['organization/example-org/Actions/actions_linux/minutes','0.00000000000000001'],
    ['organization/example-org/Packages/packages_storage/GB-hours','0']
  ])
  const total = page.observations.find(point => point.metricId === 'github.daily_metered_cost')!
  assert.deepEqual([total.resourceId,total.coverage,total.currency,total.periodStart,total.periodEnd],
    ['organization/example-org','account','USD','2026-11-30T00:00:00.000Z','2026-12-01T00:00:00.000Z'])
  assert.equal(total.costEvidence?.billingAccountId,undefined)
  assert.equal(page.completedDailyCostWindow,undefined)
  assert.equal(discoverConnectionCapabilities('github',page).resources,'unknown')
  for (const url of calls.filter(url => url.pathname !== reports.budgets)) {
    assert.deepEqual(Object.fromEntries(url.searchParams),{year:'2026',month:'11',day:'30'})
  }
})

test('GitHub attaches exact report inputs to the existing SKU net observation',async () => {
  const summary = new Response(`{"organization":"Example-Org","timePeriod":{"year":2026,"month":11,"day":30},"usageItems":[
    {"product":"Actions","sku":"actions_linux","unitType":"minutes","pricePerUnit":8.0000000000000001e-3,
      "grossQuantity":1000,"grossAmount":8.0000000000000001,"discountAmount":0,"netAmount":8.0000000000000001}]}`,
    {headers:{'content-type':'application/json'}})
  const {observations} = await appSummary(summary)
  const net = observations.find(point => point.metricId === 'github.daily_net_cost')!
  assert.equal(net.value,'8.0000000000000001')
  assert.deepEqual(net.costEvidence?.githubSku,{gross:'8.0000000000000001',discount:'0',quantity:'1000',rate:'0.0080000000000000001'})
  assert.deepEqual(observations.filter(point => point.costEvidence?.githubSku).map(point => point.metricId),['github.daily_net_cost'])
})

test('empty organization reports produce no measurements and explicit zero amounts are retained', async () => {
  const empty = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({}))
  assert.deepEqual(empty.observations,[])
  assert.equal(empty.error,undefined)
  assert.equal(empty.completedDailyCostWindow,undefined)
  assert.equal(empty.sources?.find(source => source.id === 'usage_summary')?.status,'no_data')
  const zero = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({
    ai:Response.json(report([{unitType:'credits',discountAmount:0,netAmount:0}])),
    summary:Response.json(report([{product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:0}]))
  }))
  assert.equal(value(zero.observations,'daily_metered_cost'),'0')
  assert.equal(value(zero.observations,'daily_ai_credit_cost'),'0')
  assert.equal(value(zero.observations,'daily_ai_gross_amount'),undefined)
  assert.equal(value(zero.observations,'daily_ai_discount_amount'),'0')
})

test('a missing SKU net amount allows the measured details and withholds the total', async () => {
  const summary = Response.json(report([
    {product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:0},
    {product:'Packages',sku:'packages_storage',unitType:'GB-hours',grossQuantity:1}
  ]))
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({summary}))
  assert.equal(value(page.observations,'daily_metered_cost'),undefined)
  assert.equal(value(page.observations,'daily_net_cost'),'0')
  assert.equal(value(page.observations,'daily_gross_quantity'),'1')
})

test('organization summary rejects a foreign scope, currency, or duplicate SKU row', async () => {
  const row = {product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:10}
  for (const payload of [{...report([row]),organization:'other-org'}, {...report([row]),timePeriod:{...timePeriod,day:29}},
    report([row,{...row,product:'actions'}]),report([{...row,currency:'EUR'}])]) {
    const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({summary:Response.json(payload)}))
    assert.equal(page.error,'invalid_response')
    assert.equal(value(page.observations,'daily_metered_cost'),undefined)
    assert.equal(value(page.observations,'daily_net_cost'),undefined)
  }
})

test('a report advertising a continuation cannot yield a complete daily total', async () => {
  const summary = Response.json(report([{product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:2}]),{
    headers:{link:'<https://api.github.com/organizations/example-org/settings/billing/usage/summary?page=2>; rel="next"'}
  })
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({summary}))
  assert.equal(page.error,'invalid_response')
  assert.equal(value(page.observations,'daily_metered_cost'),undefined)
})

test('HTTP partial content is unavailable even when the response body has a matching date', async () => {
  const summary = Response.json(report([{product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:2}]),{status:206})
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({summary}))
  assert.equal(page.error,'invalid_response')
  assert.deepEqual(page.observations,[])
})

test('budget collection reads the final page before publishing scoped USD limits', async () => {
  const calls: URL[] = []
  const first = [budget('hard',0),...Array.from({length:99},(_,i) => ({...budget('license-' + i,80),budget_product_skus:['copilot_business']}))]
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({budgetPage(page) {
    if (page === 1) return Response.json({has_next_page:true,total_count:101,budgets:first})
    assert.equal(page,2)
    return Response.json({has_next_page:false,total_count:101,budgets:[{
      ...budget('soft',20,false),budget_alerting:{alert_recipients:['private-login']}
    }]})
  }},calls))
  assert.deepEqual(calls.filter(url => url.pathname === reports.budgets).map(url => Object.fromEntries(url.searchParams)),[
    {per_page:'100',page:'1'},{per_page:'100',page:'2'}
  ])
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value,point.currency,point.coverage,point.resourceId]),[
    ['github.hard_budget','0','USD','resource','organization/example-org/budget/hard'],
    ['github.soft_budget','20','USD','resource','organization/example-org/budget/soft']
  ])
  assert.ok(!JSON.stringify(page).includes('private-login'))
})

test('an incomplete budget scan retains independent usage and emits no partial caps', async () => {
  const first = Array.from({length:100},(_,i) => budget('cap-' + i,i))
  const budgetPage = (page: number) => Response.json({has_next_page:page === 1,total_count:101,
    budgets:page === 1 ? first : [first[0]]})
  const summary = Response.json(report([{product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:3}]))
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({summary,budgetPage}))
  assert.equal(value(page.observations,'daily_metered_cost'),'3')
  assert.equal(value(page.observations,'hard_budget'),undefined)
  assert.equal(page.error,'invalid_response')
  assert.equal(page.sources?.find(source => source.id === 'budgets')?.status,'unavailable')
})

test('documented AI credit and sandbox SKUs distinguish spend budgets from license counts', async () => {
  const identified = ['copilot_ai_credit','sandbox_linux','ghas_code_security_licenses','unknown']
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({budgetPage() {
    return Response.json({has_next_page:false,total_count:4,budgets:identified.map(id => ({
      ...budget(id,25),budget_product_skus:[id]
    }))})
  }}))
  assert.deepEqual(page.observations.map(point => point.resourceId),[
    'organization/example-org/budget/copilot_ai_credit','organization/example-org/budget/sandbox_linux'
  ])
})

test('the budget scan stops at the request cap without publishing a truncated list', async () => {
  const calls: URL[] = []
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({budgetPage(page) {
    return Response.json({has_next_page:true,total_count:401,
      budgets:Array.from({length:100},(_,i) => budget(`cap-${page}-${i}`,20))})
  }},calls))
  assert.equal(calls.filter(url => url.pathname === reports.budgets).length,4)
  assert.deepEqual(page.observations,[])
  assert.equal(page.error,'invalid_response')
})

test('a successful source and a forbidden or throttled source carry independent results and retry evidence', async () => {
  const retryAt = 1_900_000_000_000
  const ai = new Response(null,{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':'1900000000'}})
  const summary = Response.json(report([{product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:3}]))
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({ai,summary,
    budgetPage:() => new Response(null,{status:403})}))
  assert.equal(value(page.observations,'daily_metered_cost'),'3')
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,retryAt)
  assert.deepEqual(page.sources?.map(source => [source.id,source.status,source.error]),[
    ['ai_credit_usage','unavailable','rate_limited'],['usage_summary','available',undefined],['budgets','unavailable','unauthorized']
  ])
})

test('a 403 with a secondary rate limit message uses the documented retry fallback', async () => {
  const start = Date.now()
  const ai = Response.json({message:'You have exceeded a secondary rate limit.'},{status:403})
  const page = await collectProviderPage('github',credentials,asOf,undefined,gitHubFetch({ai}))
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt! >= start + 60_000 && page.retryAt! <= Date.now() + 60_000)
})

test('history reads only the two day-scoped usage reports and retains the collection timestamp', async () => {
  const calls: URL[] = []
  const summary = Response.json(report([{product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:2}]))
  const page = await collectProviderHistory('github',credentials,'2026-11-30',asOf,gitHubFetch({summary},calls))
  assert.equal(value(page.observations,'daily_metered_cost'),'2')
  assert.ok(page.observations.every(point => point.observedAt === asOf))
  assert.deepEqual(calls.map(url => url.pathname),[reports.ai,reports.summary])
  assert.equal(providerHistoryFloor('github',Date.parse('2028-02-29T23:45:00.000Z')),'2026-02-28')
  assert.deepEqual(await collectProviderHistory('github',credentials,'2026-02-27','2028-02-29T23:45:00.000Z',async () => {
    assert.fail('retention boundary sent an upstream request')
  }),{observations:[]})
})
