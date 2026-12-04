import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectProviderHistory, collectProviderPage, discoverConnectionCapabilities } from '../src/index.ts'
import { mapCostRecords } from '../src/cost-mapping.ts'

const asOf = '2026-12-01T02:00:00.000Z'
const received = '2026-12-01T02:00:01.432Z'
const stamp = '2026-11-30T00:00:00.000Z'
const credentials = {username:'octocat',apiKey:'fixture-personal-token'}
const profile = {login:'Octocat',id:1234,type:'User'}
const date = {year:2026,month:11,day:30}
const credit = {product:'Copilot AI Credits',sku:'AI Credit',model:'Example',unitType:'ai-credits',netAmount:1,netQuantity:100}
const line = {product:'Actions',sku:'actions_linux',unitType:'minutes',netAmount:0,grossQuantity:42}
const personalReport = (usageItems: unknown[], fields: Record<string,unknown> = {}) => ({user:'Octocat',timePeriod:date,usageItems,...fields})
const userSummary = 'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-a-user'

function github(options: {profile?: Response; login?: string; ai?: Response; summary?: Response} = {}, paths: URL[] = []): typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    paths.push(url)
    assert.equal(url.origin,'https://api.github.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'),'Bearer fixture-personal-token')
    assert.equal(headers.get('x-github-api-version'),'2026-03-10')
    if (url.pathname === '/user') return options.profile ?? Response.json(profile)
    const path = '/users/' + (options.login ?? 'octocat') + '/settings/billing'
    if (url.pathname === path + '/usage/summary') return options.summary ?? Response.json(personalReport([line]))
    assert.equal(url.pathname, path + '/ai_credit/usage')
    return options.ai ?? Response.json(personalReport([credit]))
  }
}

test('personal billing uses authenticated account and individual report shapes without requesting organization budgets', async () => {
  const calls: URL[] = []
  const summary = new Response('{"user":"octocat","timePeriod":{"year":2026,"month":11,"day":30},"usageItems":[{"product":"Copilot","sku":"credit","unitType":"ai-credits","netAmount":1},{"product":"Actions","sku":"linux","unitType":"minutes","netAmount":0.00000000000000001}]}',
    {headers:{'content-type':'application/json'}})
  const page = await collectProviderPage('github',credentials,asOf,undefined,github({summary},calls))
  assert.equal(calls.length,3)
  assert.equal(calls[0]?.pathname,'/user')
  for (const url of calls.slice(1)) assert.deepEqual(Object.fromEntries(url.searchParams),{year:'2026',month:'11',day:'30'})
  assert.deepEqual(page.sources?.map(({id,status}) => [id,status]).sort(),[
    ['personal_ai_credit_usage','available'],['personal_usage_summary','available']
  ])
  const cost = page.observations.find(o => o.metricId === 'github.daily_metered_cost')!
  const ai = page.observations.find(o => o.metricId === 'github.daily_ai_credit_cost')!
  assert.deepEqual([cost.value,cost.resourceId,cost.periodStart,cost.currency,cost.coverage,cost.costEvidence?.billingAccountId],
    ['1.00000000000000001','user/1234',stamp,'USD','account','user/1234'])
  assert.deepEqual([ai.value,ai.coverage],['1','account'])
  const scopes = discoverConnectionCapabilities('github',page)
  assert.equal(scopes.billing,'supported')
  assert.equal(scopes.quotas,'unsupported')
  assert.notEqual(scopes.resources,'supported')
  const [record, ...duplicates] = await mapCostRecords('github','personal',page.observations)
  assert.equal(duplicates.length,0)
  assert.deepEqual([record!.sourceRef,record!.reportedCost,record!.billedCost,record!.effectiveCost,record!.listCost,record!.contractedCost],
    [userSummary,cost.value,null,null,null,null])
  const [organization] = await mapCostRecords('github','org', [{...cost, resourceId:'organization/example',costEvidence:{billingAccountId:'1234'}}])
  assert.notEqual(record!.billingAccountKey,organization!.billingAccountKey)
})

test('billing history follows the verified account through a handle change and keeps the same ledger identity', async () => {
  const original = await collectProviderPage('github',credentials,asOf,undefined,github())
  const renamed = await collectProviderHistory('github',{...credentials,githubUserId:'1234'},'2026-11-30',asOf,github({
    login:'renamed',profile:Response.json({...profile,login:'Renamed'}),
    summary:Response.json(personalReport([line],{user:'Renamed'})),ai:Response.json(personalReport([],{user:'Renamed'}))
  }))
  const [[before], [after]] = await Promise.all([
    mapCostRecords('github','first',original.observations),mapCostRecords('github','second',renamed.observations)
  ])
  assert.equal(before?.reportedCost,'0')
  assert.equal(after?.sourceRecordKey,before?.sourceRecordKey)
  assert.equal(after?.billingAccountKey,before?.billingAccountKey)
  assert.deepEqual(renamed.completedDailyCostWindow,{
    start:'2026-11-30',end:'2026-12-01',accountReceipt:{billingAccountId:'user/1234',observedAt:asOf,completeness:'complete'}
  })
  assert.ok(renamed.observations.every(point => point.observedAt === asOf))
})

test('personal GitHub preserves net and measured quantity when the optional SKU rate is unusable',async () => {
  for (const pricePerUnit of [undefined,null,'invalid',-1,'1e101',{}]) {
    const summary = Response.json(personalReport([{...line,pricePerUnit}]))
    const {observations} = await collectProviderPage('github',credentials,asOf,undefined,github({summary}))
    const net = observations.find(point => point.metricId === 'github.daily_net_cost')!
    assert.equal(net.value,'0')
    assert.deepEqual(net.costEvidence?.githubSku,{quantity:'42'})
    assert.equal(observations.find(point => point.metricId === 'github.daily_metered_cost')?.value,'0')
    assert.equal(observations.find(point => point.metricId === 'github.daily_gross_quantity')?.value,'42')
  }
  const summary = Response.json(personalReport([{...line,pricePerUnit:0}]))
  const {observations} = await collectProviderPage('github',credentials,asOf,undefined,github({summary}))
  assert.equal(observations.find(point => point.metricId === 'github.daily_net_cost')?.costEvidence?.githubSku?.rate,'0')
})

test('personal daily summary classifies its receipt from the normalized account total', async () => {
  for (const [usageItems,completeness,value] of [
    [[line],'complete','0'],
    [[{...line,netAmount:-2.125}],'complete','-2.125'],
    [[{product:line.product,sku:line.sku,unitType:line.unitType}],'partial',undefined],
    [[],'unknown',undefined]
  ] as const) {
    const page = await collectProviderPage('github',credentials,asOf,undefined,github({
      summary:Response.json(personalReport([...usageItems]))
    }),() => received)
    assert.deepEqual(page.completedDailyCostWindow,{
      start:'2026-11-30',end:'2026-12-01',accountReceipt:{billingAccountId:'user/1234',observedAt:received,completeness}
    })
    const total = page.observations.find(point => point.metricId === 'github.daily_metered_cost')
    assert.equal(total?.value,value)
    assert.equal(total?.observedAt,value === undefined ? undefined : received)
  }
})

test('personal history stamps the daily aggregate while the independent AI response is pending', async () => {
  const fixture = github()
  const ai = Promise.withResolvers<void>()
  const timestamps: string[] = []
  const read = collectProviderHistory('github',credentials,'2026-11-30',asOf,async (input,init) => {
    if (String(input).includes('/ai_credit/usage')) await ai.promise
    return fixture(input,init)
  },undefined,() => {
    timestamps.push(received)
    return received
  })
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(timestamps,[received])
  } finally {
    ai.resolve()
  }
  const page = await read
  assert.equal(page.completedDailyCostWindow?.accountReceipt?.observedAt,received)
  for (const point of page.observations) {
    assert.equal(point.observedAt,point.metricId === 'github.daily_metered_cost' ? received : asOf)
  }
})

test('invalid and cross-account personal credentials never request a billing report', async () => {
  const calls: URL[] = []
  await assert.rejects(collectProviderPage('github',{...credentials,organization:'also-org'},asOf,undefined,github({},calls)), {code:'invalid_credentials'})
  assert.equal(calls.length,0)
  await assert.rejects(collectProviderPage('github',{...credentials,username:'octocat/../../orgs'},asOf,undefined,github({},calls)), {code:'invalid_credentials'})
  assert.equal(calls.length,0)
  await assert.rejects(collectProviderPage('github',credentials,asOf,undefined,github({profile:Response.json({...profile,login:'foreign'})},calls)), {code:'unauthorized'})
  await assert.rejects(collectProviderPage('github',{...credentials,githubUserId:'4567'},asOf,undefined,github({},calls)), {code:'unauthorized'})
  assert.deepEqual(calls.map(url => url.pathname),['/user','/user'])
})

test('personal collection retains clean credit rows independently of summary failure or missing amounts', async () => {
  for (const summary of [
    Response.json(personalReport([line],{user:'foreign'})),
    Response.json(personalReport([line],{organization:'org'})),
    Response.json(personalReport([line],{timePeriod:{...date,day:29}})),
    Response.json(personalReport([line],{currency:'EUR'})),
    Response.json(personalReport([line]),{headers:{link:'<https://api.github.com>; rel="next"'}}),
    new Response(null,{status:403}),
    new Response(null,{status:429,headers:{'retry-after':'60'}}),
    Response.json(personalReport([{...line,netAmount:null}])),
    Response.json(personalReport([]))
  ]) {
    let receipts = 0
    const page = await collectProviderPage('github',credentials,asOf,undefined,github({summary}),() => {
      receipts++
      return received
    })
    assert.equal(page.observations.find(o => o.metricId === 'github.daily_metered_cost'),undefined)
    assert.equal(page.observations.find(o => o.metricId === 'github.daily_ai_credit_cost')?.value,'1')
    if (page.sources?.find(source => source.id === 'personal_usage_summary')?.status === 'unavailable') {
      assert.equal(page.completedDailyCostWindow,undefined)
      assert.equal(receipts,0)
    }
    if (summary.status === 429) {
      assert.equal(page.error,'rate_limited')
      assert.ok(page.retryAt)
    }
  }
  const own = await collectProviderPage('github',credentials,asOf,undefined,github({ai:Response.json(personalReport([{...credit,unitType:'requests'}]))}))
  assert.equal(own.error,'invalid_response')
  assert.equal(own.observations.find(o => o.metricId === 'github.daily_metered_cost')?.value,'0')
})

test('a revoked personal token invalidates both source statuses before returning any billing rows', async () => {
  const calls: URL[] = []
  await assert.rejects(collectProviderPage('github',credentials,asOf,undefined,github({profile:new Response(null,{status:401})},calls)), {
    code:'unauthorized',sources:[
      {id:'personal_ai_credit_usage',status:'unavailable',error:'unauthorized'},
      {id:'personal_usage_summary',status:'unavailable',error:'unauthorized'}
    ]
  })
  assert.deepEqual(calls.map(url => url.pathname),['/user'])
})

test('a rejected date shape is distinct from a transient personal report outage', async () => {
  for (const [status,error] of [[400,'invalid_response'],[404,'upstream_error'],[503,'upstream_error']] as const) {
    const page = await collectProviderPage('github',credentials,asOf,undefined,github({summary:new Response(null,{status})}))
    assert.equal(page.error,error)
    assert.deepEqual(page.sources?.find(source => source.id === 'personal_usage_summary'),
      {id:'personal_usage_summary',status:'unavailable',error})
    assert.equal(page.completedDailyCostWindow,undefined)
    assert.ok(page.observations.some(point => point.metricId === 'github.daily_ai_credit_cost'))
  }
})

test('a personal report timeout preserves observations from the other source', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const fetchFixture = github()
  const ready = Promise.withResolvers<void>()
  const read = collectProviderPage('github',credentials,asOf,undefined,async (input,init) => {
    if (!String(input).includes('/usage/summary')) return fetchFixture(input,init)
    return new Promise((_resolve,reject) => {
      init?.signal?.addEventListener('abort',() => reject(new DOMException('Aborted','AbortError')),{once:true})
      ready.resolve()
    })
  })
  await ready.promise
  // Let the locally completed report finish decoding before advancing the pending read's deadline.
  await new Promise<void>(resolve => setImmediate(resolve))
  t.mock.timers.tick(8_000)
  const page = await read
  assert.equal(page.error,'timeout')
  assert.equal(page.completedDailyCostWindow,undefined)
  assert.ok(page.observations.some(point => point.metricId === 'github.daily_ai_credit_cost'))
})
