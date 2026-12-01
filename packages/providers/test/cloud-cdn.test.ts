import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { collectProvider } from '../src/index.ts'

const asOf = '2026-11-30T15:00:00.000Z'
const key = {apiKey:'fixture-api-key'}
const hetzner = {...key,serverId:'128241'}
const scaleway = {...key,organizationUuid:'86abe6a1-4671-4d24-86a8-c4bddda985b3'}
const daily = {periodStart:'2026-11-29T00:00:00.000Z',periodEnd:'2026-11-30T00:00:00.000Z'}
const monthly = {periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'}

const cases = [
  {id:'fal',credentials:key,url:'https://api.fal.ai/v1/account/billing?expand=credits',
    auth:['authorization','Key ' + key.apiKey], resource:'account',
    expected:[['available_credits','55.00000000000000001','money','balance','USD']]},
  {id:'hetzner',credentials:hetzner,url:'https://api.hetzner.cloud/v1/servers/128241',
    auth:['authorization','Bearer ' + key.apiKey], resource:'server/128241',
    expected:[['outbound_traffic_bytes','129543','bytes','gauge',undefined],['included_traffic_bytes','21990232555520','bytes','limit',undefined],['inbound_traffic_bytes','35903','bytes','gauge',undefined]]},
  {id:'bunny',credentials:key,url:'https://api.bunny.net/statistics?loadBandwidthUsed=true&loadRequestsServed=true&loadOriginTraffic=true&loadOriginResponseTimes=true&loadOriginShieldBandwidth=true&loadErrors=true&dateFrom=2026-11-29T00%3A00%3A00.000Z&dateTo=2026-11-29T23%3A59%3A59.999Z',
    auth:['accesskey',key.apiKey],resource:'account',period:daily,
    expected:[['daily_bandwidth_bytes','345678','bytes','period_total',undefined],['daily_requests_served','1785','requests','period_total',undefined],['daily_origin_traffic_bytes','0','bytes','period_total',undefined]]},
  {id:'scaleway',credentials:scaleway,url:'https://api.scaleway.com/billing/v2beta1/consumptions?organization_id=' + scaleway.organizationUuid + '&page=1&page_size=100&billing_period=2026-11',
    auth:['x-auth-token',key.apiKey],resource:'organization/' + scaleway.organizationUuid,period:monthly,
    expected:[['current_month_consumption','1.648','money','cost','EUR'],['current_month_consumption','0.000000001','money','cost','USD']]}
] as const

async function fixture(id: string) {
  return await readFile(new URL('./fixtures/' + id + '.json', import.meta.url), 'utf8')
}

for (const example of cases) {
  test(example.id + ' reads safely scoped usage or billing data', async () => {
    const body = await fixture(example.id)
    let reads = 0
    const rows = await collectProvider(example.id,example.credentials,asOf,async (url,init) => {
      reads++
      if (example.id === 'scaleway' && !String(url).includes('/consumptions?')) return new Response(null,{status:403})
      const path = new URL(String(url)).pathname
      if ((example.id === 'fal' && path !== '/v1/account/billing') ||
          (example.id === 'bunny' && path !== '/statistics')) return new Response(null,{status:403})
      assert.equal(String(url),example.url)
      assert.equal(init?.method,'GET')
      assert.equal(init?.redirect,'manual')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get(example.auth[0]),example.auth[1])
      const credentials = ['authorization','accesskey','x-auth-token']
      assert.equal(credentials.filter(header => headers.has(header)).length,1)
      return new Response(body,{headers:{'Content-Type':'application/json'}})
    })
    assert.equal(reads,example.id === 'fal' ? 6 : example.id === 'scaleway' ? 3 : example.id === 'bunny' ? 2 : 1)
    assert.deepEqual(rows.map(row => [row.metricId,row.value,row.unit,row.kind,row.currency]),
      example.expected.map(([id,...rest]) => [example.id + '.' + id,...rest]))
    for (const row of rows) {
      assert.equal(row.resourceId,example.resource)
      assert.equal(row.coverage,example.id === 'hetzner' ? 'resource' : 'account')
      if ('period' in example) {
        assert.equal(row.periodStart,example.period.periodStart)
        assert.equal(row.periodEnd,example.period.periodEnd)
      } else assert.equal(row.periodStart,undefined)
      if (example.id === 'scaleway') assert.equal(row.providerUpdatedAt,'2026-11-30T13:30:00.000Z')
    }
  })
}

test('missing data, mismatched scope or incomplete pages fail safely', async () => {
  const scalewayBody = JSON.parse(await fixture('scaleway'))
  const invalid = [
    ['fal',key,{username:'some-team'}],
    ['fal',key,{credits:{current_balance:-1,currency:'USD'}}],
    ['fal',key,{credits:{current_balance:1,currency:'ABC'}}],
    ['hetzner',hetzner,{server:{id:1, included_traffic:1000, outgoing_traffic:0}}],
    ['bunny',key,{TotalBandwidthUsed:0}],
    ['scaleway',scaleway,{...scalewayBody,total_count:4}],
    ['scaleway',scaleway,{...scalewayBody,consumptions:Array(100).fill(scalewayBody.consumptions[0]),total_count:101}],
    ['scaleway',scaleway,{...scalewayBody,consumptions:[],total_count:0}],
    ['scaleway',scaleway,{...scalewayBody,consumptions:[{...scalewayBody.consumptions[0],consumer_id:'another-org'}],total_count:1}],
    ['scaleway',scaleway,{...scalewayBody,consumptions:[{...scalewayBody.consumptions[0],value:{currency_code:'EUR',units:1,nanos:-1}}],total_count:1}]
  ] as const
  for (const [id,credentials,body] of invalid) {
    await assert.rejects(collectProvider(id,credentials,asOf,async () => Response.json(body)),{code:'invalid_response'})
  }
  const [allowance] = await collectProvider('hetzner',hetzner,asOf,async () =>
    Response.json({server:{id:128241,included_traffic:1000,outgoing_traffic:null}}))
  assert.equal(allowance?.metricId,'hetzner.included_traffic_bytes')
  await assert.rejects(collectProvider('hetzner',{...hetzner,serverId:'../128241'},asOf,async () => assert.fail('Unexpected upstream read')),{code:'invalid_credentials'})
  await assert.rejects(collectProvider('scaleway',{...scaleway,organizationUuid:'invalid-org'},asOf,async () => assert.fail('Unexpected upstream read')),{code:'invalid_credentials'})
})
