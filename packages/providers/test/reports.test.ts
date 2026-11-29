import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { collectProvider } from '../src/index.ts'

const asOf = '2026-11-29T17:55:24.000Z'
const key = {apiKey:'test-reports-only'}
const account = '00000000000000000000000000000000'
const database = '00000000-0000-4000-8000-000000000001'
interface Example {
  id: string
  url: string
  auth?: readonly [string,string]
  credentials?: Record<string,string>
  values: string[]
}
const examples: Example[] = [
  {id:'cloudflare',url:'https://api.cloudflare.com/client/v4/accounts/' + account + '/d1/database/' + database + '?fields=file_size',credentials:{...key,accountId:account,databaseId:database},values:['143360']},
  {id:'twilio',url:'https://api.twilio.com/2010-04-01/Accounts/AC' + account + '/Balance.json',credentials:{...key,accountSid:'AC' + account},auth:['authorization','Basic ' + btoa('AC' + account + ':' + key.apiKey)],values:['48.23']},
  {id:'openai',url:'https://api.openai.com/v1/organization/costs?bucket_width=1d&limit=1&start_time=1795824000&end_time=1795910400',values:['0.000000000000000123']},
  {id:'anthropic',url:'https://api.anthropic.com/v1/organizations/analytics/cost?limit=1&starting_at=2026-11-28T00%3A00%3A00.000Z&ending_at=2026-11-29T00%3A00%3A00.000Z',auth:['x-api-key',key.apiKey],values:['-12.34000001','50']},
  {id:'sendgrid',url:'https://api.sendgrid.com/v3/user/credits',values:['650','1000','350']}
]
for (const example of examples) {
  test(example.id + ' maps official fields, validates the read URL and uses one request', async () => {
    const body = await readFile(new URL('./fixtures/' + example.id + '.json',import.meta.url),'utf8')
    let calls = 0
    const rows = await collectProvider(example.id,example.credentials ?? key,asOf,async (input,init) => {
      calls++
      assert.equal(String(input),example.url)
      assert.equal(init?.redirect,'manual')
      assert.equal(init?.method,'GET')
      const headers = new Headers(init?.headers)
      const [header,value] = example.auth ?? ['authorization','Bearer ' + key.apiKey]
      assert.equal(headers.get(header),value)
      if (example.id === 'anthropic') {
        assert.equal(headers.get('anthropic-beta'),'analytics-usage-cost-2026-08-24')
        assert.equal(headers.get('anthropic-version'),'2026-10-21')
      }
      return new Response(body,{headers:{'content-type':'application/json'}})
    })
    assert.equal(calls,1)
    assert.deepEqual(rows.map(row => row.value),example.values)
    if (example.id === 'cloudflare') {
      assert.equal(rows[0]?.resourceId,'d1/' + database)
      assert.equal(rows[0]?.unit,'bytes')
    }
    if (['openai','anthropic'].includes(example.id)) {
      assert.equal(rows[0]?.periodStart,'2026-11-28T00:00:00.000Z')
      assert.equal(rows[0]?.periodEnd,'2026-11-29T00:00:00.000Z')
    }
    if (example.id === 'anthropic') assert.equal(rows[0]?.providerUpdatedAt,'2026-11-29T09:20:15.123Z')
    if (example.id === 'twilio') assert.equal(rows[0]?.currency,'EUR')
  })
}
test('incomplete or mismatched reporting windows cannot become an authoritative zero', async () => {
  for (const id of ['openai','anthropic']) {
    const body = JSON.parse(await readFile(new URL('./fixtures/' + id + '.json',import.meta.url),'utf8'))
    for (const changed of [{...body, has_more:true}, {...body,data:[]}, {...body,next_page:'cursor'}]) {
      await assert.rejects(collectProvider(id,key,asOf,async()=>Response.json(changed)),{code:'invalid_response'})
    }
    if (id === 'anthropic') {
      body.data_refreshed_at = '2026-11-28T12:00:00Z'
    } else {
      body.data[0].start_time--
    }
    await assert.rejects(collectProvider(id,key,asOf,async()=>Response.json(body)),{code:'invalid_response'})
  }
})
