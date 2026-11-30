import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { collectProvider } from '../src/index.ts'

const now = '2026-11-30T15:00:00.000Z'
const apiKey = 'fixture-api-key'
const accountUuid = '86abe6a1-4671-4d24-86a8-c4bddda985b3'
const clusterId = 'acd34433-f919-463b-9371-d91159d00db9'
const qdrantKey = {apiKey,accountUuid,clusterId}
const readFixture = (provider: string) => readFile(new URL('./fixtures/' + provider + '.json', import.meta.url),'utf8')
const reply = (body: string) => new Response(body,{headers:{'Content-Type':'application/json'}})

test('Better Stack sums finalized per-source log ingestion at source precision', async () => {
  const body = await readFixture('betterstack')
  const [point] = await collectProvider('betterstack',{apiKey},now,async (url,init) => {
    if (!String(url).includes('/usage/logs?')) return new Response(null,{status:403})
    assert.equal(String(url),'https://betterstack.com/api/v2/usage/logs?dimension=volume&resolution=day&from=2026-11-29&to=2026-11-29')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ' + apiKey)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    return reply(body)
  })
  assert.equal(point?.value,'9007199254740995')
  assert.equal(point?.metricId,'betterstack.previous_day_log_bytes')
  assert.equal(point?.kind,'period_total')
  assert.equal(point?.unit,'bytes')
  assert.equal(point?.coverage,'account')
  assert.equal(point?.periodStart,undefined)
  assert.equal(point?.reportedDate,'2026-11-29')
})

test('Mistral reports the current amount against the spending cap and its source currency', async () => {
  const body = await readFixture('mistral')
  const points = await collectProvider('mistral',{apiKey},now,async (url,init) => {
    if (!String(url).endsWith('/spend-limit')) return new Response(null,{status:403})
    assert.equal(String(url),'https://api.mistral.ai/v1/admin/spend-limit')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('x-api-key'),apiKey)
    assert.equal(headers.has('authorization'),false)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    return reply(body)
  })
  assert.deepEqual(points.map(p => [p.metricId,p.value,p.unit,p.kind,p.currency,p.periodStart]),[
    ['mistral.current_spend_against_limit','12.34567890123456789','money','cost','EUR',undefined],
    ['mistral.monthly_spend_limit','250','money','limit','EUR',undefined],
    ['mistral.spend_limit_remaining','237.65432109876543211','money','gauge','EUR',undefined],
    ['mistral.api_spend_against_limit','10','money','gauge','EUR',undefined],
    ['mistral.vibe_spend_against_limit','2.34567890123456789','money','gauge','EUR',undefined]
  ])
})

test('Qdrant Cloud reads current cluster disk and RAM usage in bytes', async () => {
  const body = await readFixture('qdrant')
  const points = await collectProvider('qdrant',qdrantKey,now,async (url,init) => {
    if (!new URL(String(url)).pathname.endsWith('/usage-metrics')) return new Response(null,{status:403})
    assert.equal(String(url),'https://api.cloud.qdrant.io/api/monitoring/v1/accounts/' + accountUuid +
      '/cluster/' + clusterId + '/usage-metrics?since=2026-11-30T14%3A00%3A00.000Z&until=2026-11-30T15%3A00%3A00.000Z')
    assert.equal(new Headers(init?.headers).get('authorization'),'apikey ' + apiKey)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    return reply(body)
  })
  assert.deepEqual(points.map(p => [p.metricId,p.value,p.unit,p.kind,p.providerUpdatedAt,p.resourceId]),[
    ['qdrant.cluster_disk_bytes','123456','bytes','gauge','2026-11-30T14:55:00.000Z','cluster/' + clusterId],
    ['qdrant.cluster_ram_bytes','654321','bytes','gauge','2026-11-30T14:54:00.000Z','cluster/' + clusterId]
  ])
})

test('unfinalized, duplicate and out-of-range readings fail without publishing a measurement', async () => {
  const betterstack = JSON.parse(await readFixture('betterstack'))
  const row = betterstack.data[0]
  const mistral = JSON.parse(await readFixture('mistral'))
  const qdrant = JSON.parse(await readFixture('qdrant'))
  const invalid = [
    ['betterstack',{apiKey},{...betterstack,data:[row,row]}],
    ['betterstack',{apiKey},{...betterstack,data:[{...row,attributes:{values:[{date:'2026-11-29',value:1,finalized:false}]}}]}],
    ['betterstack',{apiKey},{...betterstack,meta:{...betterstack.meta,to:'2026-11-30'}}],
    ['mistral',{apiKey},{limits:{...mistral.limits,currency:'ABC'}}],
    ['mistral',{apiKey},{limits:{...mistral.limits,completion:{monthly_limit_reached:false,total_usage:null,usage_limit:null}}}],
    ['qdrant',qdrantKey,{disk:[{timestamp:'2026-11-30T13:57:00Z',value:0}]}],
    ['qdrant',qdrantKey,{disk:[qdrant.disk[0],qdrant.disk[0]]}],
    ['qdrant',qdrantKey,{ram:[{timestamp:'2026-11-30T15:01:00Z',value:0}]}]
  ] as const
  for (const [id,credentials,payload] of invalid) {
    await assert.rejects(collectProvider(id,credentials,now,async () => Response.json(payload)),{code:'invalid_response'})
  }
  const available = await collectProvider('mistral',{apiKey},now,async () => Response.json({limits:{currency:'USD',completion:{
    monthly_limit_reached:false,no_monthly_limit:true,total_usage:0,usage_limit:100
  }}}))
  assert.deepEqual(available.map(point => point.value),['0'])
  await assert.rejects(collectProvider('qdrant',{...qdrantKey,clusterId:'../invalid'},now,async () => assert.fail('Unexpected request')),
    {code:'invalid_credentials'})
})
