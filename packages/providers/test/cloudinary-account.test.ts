import assert from 'node:assert/strict'
import test from 'node:test'
import { findProvider, syncProviderPage } from '../src/index.ts'

const account = {provisioningAccountId:'acct-123',keyId:'example-key',apiKey:'example-secret'}
const environment = {cloudName:'my-env',keyId:'example-env-key',apiKey:'example-env-secret'}
const now = '2026-11-30T12:00:00Z'
const snapshot = {kind:'snapshot' as const,observedAt:now}
const cycle = {from_day:'2026-11-05',to_day:'2026-12-04',usage:'0.1234567890123456789',
  product_environment_breakdown:[{cloud_name:'renameable',storage_image:13}]}
const report = [{plan_name:'Example',metric_usage:[{metric:'credit',limit:100,cycles:[
  {from_day:'2026-10-05',to_day:'2026-11-04',usage:4000},cycle]}]}]

test('Enterprise account management credentials read the active credit cycle through the Provisioning API', async () => {
  assert.ok(findProvider('cloudinary')!.fields.some(field => field.id === 'provisioningAccountId'))
  const result = await syncProviderPage('cloudinary',account,snapshot,async(input,init) => {
    assert.equal(String(input),'https://api.cloudinary.com/v1_1/provisioning/accounts/acct-123/billing_usage')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic ' + btoa('example-key:example-secret'))
    return Response.json(report)
  })
  assert.deepEqual(result.observations.map(row => [row.metricId,row.value,row.unit,row.coverage,row.resourceId]),[
    ['cloudinary.credits_used','0.1234567890123456789','credits','account','account/credit-cycle/2026-11-05/2026-12-04'],
    ['cloudinary.credit_limit','100','credits','account','account/credit-cycle/2026-11-05/2026-12-04']
  ])
  assert.equal(result.observations[0]?.resetAt,undefined)
  assert.equal(result.resources,undefined)
  for (const payload of [[],[{metric_usage:[{metric:'unrecognized',cycles:[cycle]}]}]]) {
    const empty = await syncProviderPage('cloudinary',account,snapshot,async() => Response.json(payload))
    assert.deepEqual(empty.observations,[])
    assert.equal(empty.sources?.[0]?.status,'no_data')
  }
})

test('missing credit limits remain unreported and multiple active account plans never create a false total', async () => {
  const result = await syncProviderPage('cloudinary',account,snapshot,async() =>
    Response.json([{metric_usage:[{metric:'credit',cycles:[{...cycle,usage:0}]}]}]))
  assert.deepEqual(result.observations.map(row => row.value),['0'])
  for (const body of [[...report,...report],[{metric_usage:[{metric:'credit',cycles:[{...cycle,to_day:'2026-02-30'}]}]}]]) {
    await assert.rejects(syncProviderPage('cloudinary',account,snapshot,async() => Response.json(body)),{code:'invalid_response'})
  }
  for (const credentials of [{...account,cloudName:'other'}, {...account,provisioningAccountId:'../other'}]) {
    await assert.rejects(syncProviderPage('cloudinary',credentials,snapshot,async() => assert.fail()),{code:'invalid_credentials'})
  }
})

test('account credentials never fall back to an environment on denial and cannot import environment history', async () => {
  let count = 0
  await assert.rejects(syncProviderPage('cloudinary',account,snapshot,async input => {
    count++
    assert.ok(String(input).endsWith('/billing_usage'))
    return new Response(null,{status:403})
  }),{code:'unauthorized'})
  assert.equal(count,1)
  await assert.rejects(syncProviderPage('cloudinary',account,{kind:'history',date:'2026-11-25',observedAt:now},
    async() => assert.fail()),{code:'unsupported_cursor'})
  const legacy = await syncProviderPage('cloudinary',environment,snapshot,async input => {
    assert.equal(String(input),'https://api.cloudinary.com/v1_1/my-env/usage')
    return Response.json({storage:{usage:0,limit:100}})
  })
  assert.ok(legacy.observations.length)
  assert.ok(legacy.observations.every(row => row.coverage === 'resource' && row.resourceId === 'environment/my-env'))
})
