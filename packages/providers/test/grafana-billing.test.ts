import assert from 'node:assert/strict'
import test from 'node:test'
import { mapCostRecords } from '../src/cost-mapping.ts'
import { collectProvider, collectProviderHistory, findProviderContract } from '../src/index.ts'

const credentials = {apiKey:'fixture-grafana-token',organization:'fixture-org'}
const asOf = '2026-11-30T15:00:00Z'
const account = 'organization/fixture-org'
const month = {periodStart:'2026-10-01T00:00:00Z',periodEnd:'2026-10-31T23:59:59Z'}

test('Grafana records organization-level product charges and their separate native usage measurements', async () => {
  const rows = await collectProvider('grafana',credentials,asOf,async (url,init) => {
    assert.equal(String(url),'https://grafana.com/api/orgs/fixture-org/billed-usage?month=10&year=2026')
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-grafana-token')
    return new Response(`{"items":[
      {"id":42,"dimensionId":"hl","dimensionName":"Logs","unit":"GB","includedUsage":40,
        "totalUsage":109.02345678901234567,"overage":69,"amountDue":34.50,
        "periodStart":"2026-10-01T00:00:00Z","periodEnd":"2026-10-31T23:59:59Z"},
      {"id":43,"dimensionId":"hm","dimensionName":"Metrics","unit":"series","includedUsage":1000,
        "totalUsage":12755.72,"overage":11756,"amountDue":76.41,
        "periodStart":"2026-10-01T00:00:00Z","periodEnd":"2026-10-31T23:59:59Z"},
      {"id":44,"dimensionId":"hg","dimensionName":"Grafana Users","unit":"user","includedUsage":3,
        "totalUsage":4,"overage":1,"amountDue":8,
        "periodStart":"2026-10-01T00:00:00Z","periodEnd":"2026-10-31T23:59:59Z",
        "usages":[{"id":45,"stackId":16,"totalUsage":4},{"id":46,"stackId":17,"totalUsage":3}]}
    ]}`,{headers:{'content-type':'application/json'}})
  })
  assert.deepEqual(rows.map(({metricId,resourceId,coverage,value,unit,currency}) =>
    [metricId.slice('grafana.'.length),resourceId,coverage,value,unit,currency]),[
    ['previous_month_logs_charge',account,'account','34.5','money','USD'],
    ['previous_month_included',account + '/hl/GB','resource','40','units',undefined],
    ['previous_month_used',account + '/hl/GB','resource','109.02345678901234567','units',undefined],
    ['previous_month_overage',account + '/hl/GB','resource','69','units',undefined],
    ['previous_month_metrics_charge',account,'account','76.41','money','USD'],
    ['previous_month_included',account + '/hm/series','resource','1000','units',undefined],
    ['previous_month_used',account + '/hm/series','resource','12755.72','units',undefined],
    ['previous_month_overage',account + '/hm/series','resource','11756','units',undefined],
    ['previous_month_product_charge',account + '/hg','resource','8','money','USD'],
    ['previous_month_included',account + '/hg/user','resource','3','units',undefined],
    ['previous_month_used',account + '/hg/user','resource','4','units',undefined],
    ['previous_month_overage',account + '/hg/user','resource','1','units',undefined]
  ])
  for (const row of rows) {
    assert.equal(row.periodStart,'2026-10-01T00:00:00.000Z')
    assert.equal(row.periodEnd,'2026-11-01T00:00:00.000Z')
  }
  assert.deepEqual(rows.filter(row => row.kind === 'cost').map(row => row.costEvidence),[
    {billingAccountId:account,serviceName:'Logs'},
    {billingAccountId:account,serviceName:'Metrics'},
    {billingAccountId:account,serviceName:'Grafana Users'}
  ])
  const costs = await mapCostRecords('grafana','fixture-connection',rows)
  assert.deepEqual(costs.map(({serviceName,reportedCost,billedCost,focusInputVersion}) =>
    [serviceName,reportedCost,billedCost,focusInputVersion]),[
    ['Logs','34.5',null,null],['Metrics','76.41',null,null],['Grafana Users','8',null,null]
  ])
})

test('Grafana preserves explicit zero and leaves missing charge, allowance or report absent', async () => {
  const rows = await collectProvider('grafana',credentials,asOf,async () => Response.json({items:[
    {...month,dimensionId:'hl',unit:'GB',amountDue:0,overage:0, includedUsage:null},
    {...month,dimensionId:'synthetic',unit:'test executions',totalUsage:0},
    {...month,dimensionId:'hm',amountDue:null}
  ]}))
  assert.deepEqual(rows.map(({metricId,resourceId,value}) => [metricId,resourceId,value]),[
    ['grafana.previous_month_logs_charge',account,'0'],
    ['grafana.previous_month_overage',account + '/hl/GB','0'],
    ['grafana.previous_month_used',account + '/synthetic/test%20executions','0']
  ])
  assert.deepEqual(await collectProvider('grafana',credentials,asOf,async () => Response.json({items:[]})),[])
})

test('Grafana history reads the leap-month partition only on its final date', async () => {
  const observedAt = '2024-04-05T12:34:56.000Z'
  assert.deepEqual((await collectProviderHistory('grafana',credentials,'2024-02-28',observedAt,async () =>
    assert.fail('Unexpected Grafana history read'))).observations,[])
  const page = await collectProviderHistory('grafana',credentials,'2024-02-29',observedAt,async url => {
    assert.equal(String(url),'https://grafana.com/api/orgs/fixture-org/billed-usage?month=2&year=2024')
    return Response.json({items:[{dimensionId:'hm',amountDue:0,
      periodStart:'2024-02-01T00:00:00Z',periodEnd:'2024-03-01T00:00:00Z'}]})
  })
  assert.deepEqual(page.observations.map(({metricId,value,periodStart,periodEnd,observedAt}) =>
    [metricId,value,periodStart,periodEnd,observedAt]),[
    ['grafana.previous_month_metrics_charge','0','2024-02-01T00:00:00.000Z','2024-03-01T00:00:00.000Z',observedAt]
  ])
})

test('Grafana rejects invalid, duplicate, partial and out-of-period reports', async () => {
  const valid = {...month,dimensionId:'hl',amountDue:0}
  const documents = [{}, {items:null}, {items:[valid,valid]}, {items:[{...valid,dimensionId:' '}]},
    {items:[{...valid,periodStart:'2026-10-02T00:00:00Z'}]},
    {items:[{...valid,periodEnd:'2026-10-29T23:59:59Z'}]},
    {items:[{...valid,amountDue:'unknown'}]}, {items:[{...valid,totalUsage:0}]},
    {items:[{...valid,unit:' ',totalUsage:0}]},
    {items:[{...valid,unit:'GB',totalUsage:-1}]}]
  for (const body of documents) {
    await assert.rejects(collectProvider('grafana',credentials,asOf,async () => Response.json(body)),{code:'invalid_response'})
  }
  for (const init of [{status:206},{headers:{link:'<https://grafana.com/unused>; rel="next"'}}]) {
    await assert.rejects(collectProvider('grafana',credentials,asOf,async () => Response.json({items:[valid]},init)),
      {code:'invalid_response'})
  }
})

test('Grafana preserves authorization errors and rate-limit retry timing', async () => {
  for (const [httpStatus,code] of [[401,'unauthorized'],[403,'unauthorized'],[404,'upstream_error'],[409,'upstream_error']] as const) {
    await assert.rejects(collectProvider('grafana',credentials,asOf,async () => new Response(null,{status:httpStatus})),
      {code,httpStatus})
  }
  const retryAfter = 'Wed, 02 Dec 2026 00:00:00 GMT'
  await assert.rejects(collectProvider('grafana',credentials,asOf,async () => new Response(null,{
    status:429,headers:{'retry-after':retryAfter}
  })),{code:'rate_limited',retryAt:Date.parse(retryAfter)})
})

test('Grafana contract describes reviewed monthly product measurements at their stored scopes', () => {
  const contract = findProviderContract('grafana')!
  assert.equal(contract.verification,'experimental')
  for (const key of ['billing','usage','quotas','historicalUsage'] as const) {
    assert.equal(contract.verificationByCapability[key],'experimental')
  }
  assert.equal(contract.verificationByCapability.nativeFocus,'planned')
  assert.equal(contract.capabilities.nativeFocus,'unsupported')
  assert.deepEqual(contract.metrics.map(({key,scope,grain,capabilities}) => [key,scope,grain,capabilities.history]),[
    ['grafana.previous_month_logs_charge','account','monthly',true],
    ['grafana.previous_month_metrics_charge','account','monthly',true],
    ['grafana.previous_month_product_charge','resource','monthly',true],
    ['grafana.previous_month_included','resource','monthly',true],
    ['grafana.previous_month_used','resource','monthly',true],
    ['grafana.previous_month_overage','resource','monthly',true]
  ])
})
