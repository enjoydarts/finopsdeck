import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { collectProvider, collectProviderHistory, collectProviderPage } from '../src/index.ts'

const asOf = '2026-11-29T17:55:24.000Z'
const key = {apiKey:'test-reports-only'}
const account = '00000000000000000000000000000000'
const database = '00000000-0000-4000-8000-000000000001'
const cloudflareCredentials = {...key,accountId:account}
const cloudflareAccountURL = 'https://api.cloudflare.com/client/v4/accounts/' + account
const cloudflareURL = cloudflareAccountURL + '/d1/database'
const cloudflareAccountReads = [
  'GET ' + cloudflareAccountURL + '/billable-usage',
  'GET ' + cloudflareAccountURL + '/r2/metrics',
  'POST https://api.cloudflare.com/client/v4/graphql AccountUsage',
  'POST https://api.cloudflare.com/client/v4/graphql R2Bandwidth'
]
type Database = {uuid:string; name:string; file_size?:number | null}

function cloudflareRequest(url: URL, init?: RequestInit) {
  const operation = url.pathname === '/client/v4/graphql' ? ' ' + JSON.parse(String(init?.body)).operationName : ''
  return init?.method + ' ' + url.href + operation
}

function d1Response(result: Database[], page: number, total: number) {
  return {success:true, errors:[], messages:[], result,
    result_info:{count:result.length,page,per_page:100,total_count:total}}
}

function d1Rows(offset: number, count: number): Database[] {
  return Array.from({length:count}, (_, index) => {
    const id = offset + index + 1
    return {uuid:'00000000-0000-4000-8000-' + String(id).padStart(12,'0'),name:'test-db-' + id,file_size:id}
  })
}
interface Example {
  id: string
  url: string
  auth?: readonly [string,string]
  credentials?: Record<string,string>
  values: string[]
}
const examples: Example[] = [
  {id:'twilio',url:'https://api.twilio.com/2010-04-01/Accounts/AC' + account + '/Balance.json',credentials:{...key,accountSid:'AC' + account},auth:['authorization','Basic ' + btoa('AC' + account + ':' + key.apiKey)],values:['48.23']},
  {id:'openai',url:'https://api.openai.com/v1/organization/costs?bucket_width=1d&limit=31&start_time=1793232000&end_time=1795910400',values:['0.000000000000000123']},
  {id:'anthropic',url:'https://api.anthropic.com/v1/organizations/analytics/cost?time_bucket_width=1d&limit=31&starting_at=2026-10-29T00%3A00%3A00.000Z&ending_at=2026-11-29T00%3A00%3A00.000Z',auth:['x-api-key',key.apiKey],values:['-12.34000001','50']},
  {id:'sendgrid',url:'https://api.sendgrid.com/v3/user/credits',values:['650','1000','350','0']}
]
for (const example of examples) {
  test(example.id + ' maps official fields, validates the read URL and uses one request', async () => {
    const body = await readFile(new URL('./fixtures/' + example.id + '.json',import.meta.url),'utf8')
    let calls = 0
    const rows = await collectProvider(example.id,example.credentials ?? key,asOf,async (input,init) => {
      calls++
      if (String(input) !== example.url) return new Response(null,{status:403})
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
    assert.equal(calls,{openai:14,anthropic:2,twilio:3,sendgrid:5}[example.id as 'openai' | 'anthropic' | 'twilio' | 'sendgrid'])
    assert.deepEqual(rows.map(row => row.value),example.values)
    if (['openai','anthropic'].includes(example.id)) {
      assert.equal(rows[0]?.periodStart,'2026-11-28T00:00:00.000Z')
      assert.equal(rows[0]?.periodEnd,'2026-11-29T00:00:00.000Z')
    }
    if (example.id === 'anthropic') assert.equal(rows[0]?.providerUpdatedAt,'2026-11-29T09:20:15.123Z')
    if (example.id === 'twilio') assert.equal(rows[0]?.currency,'EUR')
  })
}

test('Cloudflare obtains D1 storage from the account list with legacy saved credentials', async () => {
  const body = await readFile(new URL('./fixtures/cloudflare.json',import.meta.url),'utf8')
  const accountReads: string[] = []
  let inventoryReads = 0
  const rows = await collectProvider('cloudflare',{...cloudflareCredentials,databaseId:'obsolete-value'},asOf,
    async (input, init) => {
      const url = new URL(String(input))
      if (url.origin + url.pathname !== cloudflareURL) {
        accountReads.push(cloudflareRequest(url,init))
        return new Response(null,{status:403})
      }
      inventoryReads++
      assert.deepEqual(Object.fromEntries(url.searchParams),{fields:'uuid,name,file_size',per_page:'100',page:'1'})
      assert.equal(init?.method,'GET')
      assert.equal(init?.redirect,'manual')
      assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ' + key.apiKey)
      return new Response(body,{headers:{'content-type':'application/json'}})
    })
  assert.equal(inventoryReads,1)
  assert.deepEqual(accountReads.sort(),cloudflareAccountReads)
  assert.deepEqual(rows.map(row => [row.resourceId,row.value,row.unit,row.coverage]),[
    ['d1/' + database,'143360','bytes','resource']
  ])
})

test('Cloudflare collection returns one page at a time and includes names without sizes', async () => {
  const first = d1Rows(0,100)
  const last = d1Rows(100,3)
  delete last[0]!.file_size
  last[1]!.file_size = null
  last[2]!.file_size = 0
  const requests: string[] = []
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input))
    if (url.origin + url.pathname !== cloudflareURL) return new Response(null,{status:403})
    const page = url.searchParams.get('page')!
    requests.push(page)
    return Response.json(page === '1' ? d1Response(first,1,103) : d1Response(last,2,103))
  }
  const page = await collectProviderPage('cloudflare',cloudflareCredentials,asOf,undefined,fetcher)
  assert.deepEqual(requests,['1'])
  assert.equal(page.observations.length,100)
  assert.equal(page.resources?.length,100)
  assert.equal(typeof page.nextCursor,'string')
  const next = await collectProviderPage('cloudflare',cloudflareCredentials,asOf,page.nextCursor,fetcher)
  assert.deepEqual(requests,['1','2'])
  assert.deepEqual(next.resources,last.map(row => ({id:'d1/' + row.uuid,name:row.name})))
  assert.deepEqual(next.observations.map(row => [row.resourceId,row.value]),[
    ['d1/00000000-0000-4000-8000-000000000103','0']
  ])
  assert.equal(next.nextCursor,undefined)
  requests.length = 0
  const all = await collectProvider('cloudflare',cloudflareCredentials,asOf,fetcher)
  assert.deepEqual(requests,['1','2'])
  assert.deepEqual(all,[...page.observations,...next.observations])
})

test('Cloudflare reports a confirmed empty inventory', async () => {
  const page = await collectProviderPage('cloudflare',cloudflareCredentials,asOf,undefined,
    async input => new URL(String(input)).pathname.endsWith('/d1/database')
      ? Response.json(d1Response([],1,0)) : new Response(null,{status:403}))
  assert.deepEqual(page.resources,[])
  assert.deepEqual(page.observations,[])
})

test('Cloudflare rejects incomplete pages and changes to the total during pagination', async () => {
  const records = d1Rows(0,100)
  const first = d1Response(records,1,101)
  const page = await collectProviderPage('cloudflare',cloudflareCredentials,asOf,undefined,
    async () => Response.json(first))
  await assert.rejects(collectProviderPage('cloudflare',cloudflareCredentials,asOf,page.nextCursor,
    async () => Response.json(d1Response(d1Rows(100,2),2,102))),{code:'invalid_response'})
  for (const invalid of [
    {...first,result:records.slice(0,99)},
    {...first,result:[...records.slice(0,99),records[0]]},
    {...first,result_info:{...first.result_info,page:2}},
    {...first,result_info:{...first.result_info,per_page:10000}},
    {...first,result_info:{...first.result_info,total_count:-1}},
    {...first,result_info:{...first.result_info,total_count:100.25}},
    {...first,result_info:undefined}
  ]) {
    const rejected = await collectProviderPage('cloudflare',cloudflareCredentials,asOf,undefined,
      async input => new URL(String(input)).pathname.endsWith('/d1/database')
        ? Response.json(invalid) : new Response(null,{status:403}))
    assert.equal(rejected.error,'invalid_response')
    assert.equal(rejected.resources,undefined)
    assert.deepEqual(rejected.observations,[])
  }
  await assert.rejects(collectProviderPage('cloudflare',cloudflareCredentials,asOf,'https://example.com',
    async () => assert.fail('A malformed cursor must never issue a request')),{code:'unsupported_cursor'})
})

test('Cloudflare caps the convenience collection at ten D1 pages plus four account reads', async () => {
  const pages: number[] = []
  const accountReads: string[] = []
  const fetcher: typeof fetch = async (input,init) => {
    const url = new URL(String(input))
    if (url.origin + url.pathname !== cloudflareURL) {
      accountReads.push(cloudflareRequest(url,init))
      return new Response(null,{status:403})
    }
    const page = Number(url.searchParams.get('page'))
    pages.push(page)
    return Response.json(d1Response(d1Rows((page - 1) * 100,100),page,1001))
  }
  await assert.rejects(collectProvider('cloudflare',cloudflareCredentials,asOf,fetcher),{code:'upstream_error'})
  assert.deepEqual(pages,[1,2,3,4,5,6,7,8,9,10])
  assert.deepEqual(accountReads.sort(),cloudflareAccountReads)
})
test('incomplete or mismatched reporting windows cannot become an authoritative zero', async () => {
  for (const id of ['openai','anthropic']) {
    const body = JSON.parse(await readFile(new URL('./fixtures/' + id + '.json',import.meta.url),'utf8'))
    const readDay = (payload:unknown) => id === 'openai'
      ? collectProviderHistory(id,key,'2026-11-28',asOf,async()=>Response.json(payload))
      : collectProvider(id,key,asOf,async()=>Response.json(payload))
    for (const changed of [{...body, has_more:true}, {...body,data:[body.data[0],body.data[0]]}, {...body,next_page:'cursor'}]) {
      await assert.rejects(readDay(changed),{code:'invalid_response'})
    }
    if (id === 'anthropic') {
      body.data[0].starting_at = '2026-11-28T12:00:00Z'
    } else {
      body.data[0].start_time--
    }
    await assert.rejects(readDay(body),{code:'invalid_response'})
  }
})

test('Twilio reads one balance and includes subaccounts on direct parent totals and all-category detail', async () => {
  const requests: URL[] = []
  await collectProvider('twilio',{apiKey:'sample',accountSid:'AC' + 'a'.repeat(32)},'2026-11-30T12:00:00Z',async input => {
    const url = new URL(String(input)); requests.push(url)
    const accountSid='AC' + 'a'.repeat(32)
    if(url.pathname.endsWith('/Balance.json'))return Response.json({currency:'USD',balance:'2',account_sid:accountSid})
    if(!url.pathname.endsWith('/Daily.json'))return Response.json({sid:accountSid,owner_account_sid:accountSid})
    return Response.json({usage_records:[],next_page_uri:null,page:0,page_size:100})
  })
  assert.equal(requests.filter(url => url.pathname.endsWith('/Balance.json')).length,1)
  const usage = requests.filter(url => url.pathname.endsWith('/Daily.json'))
  assert.equal(usage.length,2)
  assert.ok(usage.every(url => url.searchParams.get('IncludeSubaccounts') === 'true'))
})
