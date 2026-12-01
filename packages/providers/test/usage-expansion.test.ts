import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { collectProvider } from '../src/index.ts'

const asOf = '2026-11-29T03:10:00.000Z'
const key = {apiKey:'fixture-api-key'}
const turso = {...key,organization:'sample-org',databaseId:'sample-db'}
const cloudinary = {...key,cloudName:'sample-cloud',keyId:'fixture-key-id'}
const utcDay = {periodStart:'2026-11-28T00:00:00.000Z',periodEnd:'2026-11-29T00:00:00.000Z'}
const estDay = {periodStart:'2026-11-27T05:00:00.000Z',periodEnd:'2026-11-28T05:00:00.000Z'}

function collect(id: string, credentials: Record<string,string>, body: unknown) {
  return collectProvider(id, credentials, asOf, async () => Response.json(body))
}

const snapshots = [
  {id:'mailersend',credentials:key,url:'https://api.mailersend.com/v1/api-quota',resource:'account',
    expected:[['daily_requests_used','1000'],['daily_request_limit','1000'],['daily_requests_remaining','0']],
    period:{periodStart:'2026-11-29T00:00:00.000Z',periodEnd:'2026-11-30T00:00:00.000Z'}},
  {id:'moonshot',credentials:key,url:'https://api.moonshot.ai/v1/users/me/balance',resource:'account',
    expected:[['available_balance','49.00000000000000001'],['cash_balance','-2.18'],['voucher_balance','49.00000000000000001']]},
  {id:'turso',credentials:turso,resource:'database/2bf12f67-992d-441d-b5fb-dcb5cc7012ea',
    url:'https://api.turso.tech/v1/organizations/sample-org/databases/sample-db/usage?from=2026-11-28T00%3A00%3A00.000Z&to=2026-11-29T00%3A00%3A00.000Z',
    expected:[['daily_rows_read','9007199254740993'],['daily_rows_written','0'],['daily_bytes_synced','1250'],['daily_storage_bytes','8192'],
      ['daily_instance_rows_read','9007199254740993'],['daily_instance_rows_written','0'],['daily_instance_bytes_synced','1250'],['daily_instance_storage_bytes','8192']],period:utcDay},
  {id:'cloudinary',credentials:cloudinary,resource:'environment/sample-cloud',
    url:'https://api.cloudinary.com/v1_1/sample-cloud/usage',
    expected:[['storage_bytes','30001234'],['storage_limit_bytes','100000000'],['bandwidth_bytes','3500098'],['bandwidth_limit_bytes','210000000']]},
  {id:'postmark',credentials:key,resource:'server',url:'https://api.postmarkapp.com/stats/outbound/sends?fromdate=2026-11-27&todate=2026-11-27',
    expected:[['daily_emails_sent','615']],period:estDay}
]

for (const snapshot of snapshots) {
  test(snapshot.id + ' reads the documented endpoint with scoped output', async () => {
    const body = await readFile(new URL('./fixtures/' + snapshot.id + '.json', import.meta.url), 'utf8')
    let requests = 0
    const rows = await collectProvider(snapshot.id, snapshot.credentials, asOf, async (url, init) => {
      requests++
      if (String(url) !== snapshot.url) return new Response(null,{status:403})
      assert.equal(String(url), snapshot.url)
      assert.equal(init?.method, 'GET')
      assert.equal(init?.redirect, 'manual')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('accept'), 'application/json')
      if (snapshot.id === 'postmark') {
        assert.equal(headers.get('x-postmark-server-token'), key.apiKey)
        assert.equal(headers.has('authorization'), false)
      } else if (snapshot.id === 'cloudinary') {
        assert.equal(headers.get('authorization'), 'Basic ' + btoa(cloudinary.keyId + ':' + cloudinary.apiKey))
      } else {
        assert.equal(headers.get('authorization'), 'Bearer ' + key.apiKey)
      }
      return new Response(body, {headers:{'Content-Type':'application/json'}})
    })
    assert.equal(requests, { turso:6, postmark:4, mailersend:4, moonshot:1, cloudinary:1 }[snapshot.id as
      'turso' | 'postmark' | 'mailersend' | 'moonshot' | 'cloudinary'])
    assert.deepEqual(rows.map(row => [row.metricId, row.value]), snapshot.expected.map(([id, value]) => [snapshot.id + '.' + id, value]))
    for (const row of rows) {
      const instance=snapshot.id==='turso' && row.metricId.startsWith('turso.daily_instance_')
      assert.equal(row.resourceId, instance?snapshot.resource+'/instance/75a4c28d-67b5-42b6-9822-dafc2962d458':snapshot.resource)
      assert.equal(row.coverage, snapshot.resource === 'account' ? 'account' : 'resource')
      assert.equal(row.source, 'api')
      assert.equal(row.quality, 'actual')
      assert.equal(row.periodStart, snapshot.period?.periodStart)
      assert.equal(row.periodEnd, snapshot.period?.periodEnd)
      if (snapshot.id === 'moonshot') assert.equal(row.currency, 'USD')
      if (snapshot.id === 'mailersend') assert.equal(row.resetAt, '2026-11-30T00:00:00.000Z')
    }
  })
}

test('rejects malformed quota, result status, usage and date mismatches', async () => {
  const invalid = [
    ['mailersend', key, {quota:1000,remaining:1001,reset:'2026-11-30T00:00:00Z'}],
    ['mailersend', key, {quota:1000,remaining:0,reset:'2026-11-29T00:00:00Z'}],
    ['mailersend', key, {quota:1000,remaining:0,reset:'2026-11-30T00:01:00Z'}],
    ['moonshot', key, {code:1,status:true,data:{available_balance:1}}],
    ['moonshot', key, {code:0,status:false,data:{available_balance:1}}],
    ['turso', turso, {database:{total:{rows_read:1,rows_written:-1,bytes_synced:2}}}],
    ['cloudinary', cloudinary, {storage:{usage:1024.5}}],
    ['postmark', key, {Days:[{Date:'2026-11-28',Sent:2}],Sent:2}],
    ['postmark', key, {Days:[{Date:'2026-11-27',Sent:2}],Sent:1}],
    ['postmark', key, {Days:[],Sent:1}]
  ] as const
  for (const [id, credentials, body] of invalid) {
    await assert.rejects(collect(id, credentials, body), {code:'invalid_response'})
  }
})

test('keeps a provider-reported zero and leaves unavailable Cloudinary plan values absent', async () => {
  const rows = await collect('cloudinary', cloudinary, {storage:{usage:0},bandwidth:null})
  assert.deepEqual(rows.map(row => [row.metricId,row.value]), [['cloudinary.storage_bytes','0']])
  const emails = await collect('postmark', key, {Days:[],Sent:0})
  assert.equal(emails[0]?.value, '0')
  const balance = await collect('moonshot', key, {code:0,status:true,data:{available_balance:0}})
  assert.equal(balance[0]?.value, '0')
})

test('rejects invalid path segments and Basic auth usernames before a read', async () => {
  for (const [id, credentials] of [
    ['cloudinary', {...cloudinary,cloudName:'../another-environment'}],
    ['cloudinary', {...cloudinary,keyId:'username:with-colon'}],
    ['turso', {...turso,databaseId:'%2e%2e'}]
  ] as const) {
    await assert.rejects(collectProvider(id, credentials, asOf, async () => assert.fail('Unexpected upstream request')), {code:'invalid_credentials'})
  }
})
