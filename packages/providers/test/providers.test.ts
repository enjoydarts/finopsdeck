import {upstashResourceManifest} from '../src/upstash-account.ts'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { collectProvider, findProvider, providerCatalog, providerLocales, providerText, validateProviderTranslations } from '../src/index.ts'
import { createProviderHttp, decimal, maxResponseBytes, parseLosslessJson, validateManifests } from '../../plugin-sdk/src/index.ts'
import { supplementalAdapters } from '../src/supplemental-adapters.ts'

const asOf = '2026-11-29T15:00:00.000Z'
const credentials = {apiKey:'fixture-test-key'}
const upstashCredentials = {...credentials,databaseId:'db-test',email:'sample@example.invalid'}
function reply(body: string, status = 200, headers: Record<string,string> = {}): Response {
  return new Response(body, {status, headers:{'content-type':'application/json', ...headers}})
}
async function collectFixture(id: string) {
  const body = await readFile(new URL('./fixtures/' + id + '.json', import.meta.url),'utf8')
  return collectProvider(id, id === 'upstash' ? upstashCredentials : credentials, asOf, async () => reply(body))
}
const failure = (code: string) => ({name:'ProviderError', code, message:code})
test('manifest constraints, registry keys, locales and namespace boundaries', () => {
  validateManifests(providerCatalog)
  validateProviderTranslations()
  assert.equal(findProvider('constructor'), undefined)
  assert.throws(() => validateManifests([...providerCatalog,providerCatalog[0]!]),failure('invalid_manifest'))
  const manifest = findProvider('deepseek')!
  const broken = structuredClone(manifest)
  Reflect.set(broken.metrics[0]!, 'unit', 'dollars')
  assert.throws(() => validateManifests([broken]),failure('invalid_manifest'))
  const twilio = findProvider('twilio')!
  assert.deepEqual(twilio.connections.map(method => [method.kind,method.recommended]),
    [['oauth_client_credentials',true],['basic',false]])
  assert.throws(() => validateManifests([{...twilio,connections:twilio.connections.map(method => ({...method,recommended:true}))}]),
    failure('invalid_manifest'))
  assert.throws(() => validateManifests([{...twilio,fields:twilio.fields.filter(field => field.id !== 'clientSecret')}]),
    failure('invalid_manifest'))
  for (const p of providerCatalog) {
    for (const loc of providerLocales) {
      for (const key of ['name','description','permissions', ...p.fields.map(f => f.labelKey), ...p.metrics.map(m => m.id)]) {
        assert.notEqual(providerText(loc,p.id,key), key)
      }
    }
  }
  assert.equal(providerText('unknown','resend','description'),providerText('en','resend','description'))
  assert.equal(providerText('en','resend','deepseek.total_balance'),'deepseek.total_balance')
})
test('synthetic fixture never performs network I/O and has distinct provenance', async () => {
  const rows = await collectProvider('fixture',{},asOf,()=> { throw Error('unexpected network request') })
  assert.equal(rows[0]?.source, 'fixture')
  assert.equal(rows[0]?.quality, 'manual')
  assert.equal(rows[0]?.value, '42.5')
  await assert.rejects(collectProvider('unknown',{},asOf), failure('unknown_provider'))
  await assert.rejects(collectProvider('fixture',{},'2026-02-30T00:00:00Z'),failure('invalid_timestamp'))
})
test('DeepSeek preserves exact balances by currency', async () => {
  const body=await readFile(new URL('./fixtures/deepseek.json',import.meta.url),'utf8')
  const points=await collectProvider('deepseek',credentials,asOf,async input=>{
    const path=new URL(String(input)).pathname
    if(path==='/user/balance')return reply(body)
    if(path==='/models')return Response.json({object:'list',data:[]})
    assert.equal(path,'/files')
    return Response.json({object:'list',data:[],has_more:false})
  })
  const rows=points.filter(p=>p.kind==='balance')
  assert.equal(rows.length,6)
  assert.equal(rows[0]?.currency,'USD')
  assert.equal(rows[0]?.value,'9007199254740993.000001')
  assert.equal(rows[3]?.currency,'CNY')
  assert.equal(rows[3]?.value,'3.25')
  assert.equal(points.find(p=>p.metricId==='deepseek.balance_available')?.value,'1')
})
test('OpenRouter reads exact numeric literals and subtracts at the source scale', async () => {
  const rows = await collectFixture('openrouter')
  assert.equal(rows[2]?.value, '0.000000000000000001')
  const deficit = await collectProvider('openrouter',credentials,asOf,async()=>reply('{"data":{"total_credits":0.1,"total_usage":2e-1}}'))
  assert.equal(deficit[2]?.value,'-0.1')
})
test('Resend rolling quota, calendar month and uncapped daily quota', async () => {
  const rows = await collectFixture('resend')
  const find=(id:string)=>rows.find(row=>row.metricId==='resend.'+id)
  assert.equal(find('daily_emails')?.resetAt,'2026-11-30T10:33:03.000Z')
  assert.equal(find('daily_emails')?.periodStart,undefined)
  assert.equal(find('daily_limit')?.quotaLimitKind,'unlimited')
  assert.equal(find('daily_remaining'),undefined)
  assert.equal(find('monthly_emails')?.periodStart,'2026-11-01T00:00:00.000Z')
  assert.equal(find('monthly_emails')?.periodEnd,'2026-12-01T00:00:00.000Z')
  assert.equal(find('monthly_limit')?.value,'5000')
  assert.equal(find('monthly_remaining')?.value,'4867')
})
test('Upstash scopes data to the selected Redis database and preserves large counts', async () => {
  const rows = await collectFixture('upstash')
  assert.equal(rows[0]?.value,'9007199254740993')
  assert.equal(rows[0]?.resourceId,'redis/db-test')
  assert.equal(rows[0]?.coverage,'resource')
})
test('DigitalOcean uses the upstream data month and retains credit signs', async () => {
  const rows = await collectFixture('digitalocean')
  assert.equal(rows[0]?.value,'-2.03')
  assert.equal(rows[0]?.providerUpdatedAt,'2026-10-31T23:55:00.000Z')
  const usage = rows.find(row => row.metricId === 'digitalocean.month_to_date_usage')
  assert.equal(usage?.periodStart,'2026-10-01T00:00:00.000Z')
  assert.equal(usage?.periodEnd,'2026-11-01T00:00:00.000Z')
  assert.equal(rows.find(row => row.metricId === 'digitalocean.month_to_date_balance')?.value,'0.17')
})
test('ElevenLabs reports the supplied subscription reset',async () => {
  const rows = await collectFixture('elevenlabs')
  assert.deepEqual(rows.filter(row=>row.unit==='characters').map(row=>row.value), ['99','1000','901'])
  assert.equal(rows.find(row=>row.metricId==='elevenlabs.subscription_tier')?.resourceId,'subscription/tier/starter')
  assert.equal(rows[0]?.resetAt,new Date(1796083200000).toISOString())
})
test('only fixed GET URLs receive each credential, redirects disabled', async () => {
  const routes: Record<string,[string, string, string]> = {
    deepseek:['https://api.deepseek.com/user/balance','authorization','Bearer fixture-test-key'],
    openrouter:['https://openrouter.ai/api/v1/credits','authorization','Bearer fixture-test-key'],
    resend:['https://api.resend.com/usage','authorization','Bearer fixture-test-key'],
    upstash:['https://api.upstash.com/v2/redis/stats/db-test?period=1h','authorization','Basic ' + btoa('sample@example.invalid:fixture-test-key')],
    digitalocean:['https://api.digitalocean.com/v2/customers/my/balance','authorization','Bearer fixture-test-key'],
    elevenlabs:['https://api.elevenlabs.io/v1/user/subscription','xi-api-key','fixture-test-key']
  }
  for (const [id,[url,header,expected]] of Object.entries(routes)) {
    const calls: string[] = []
    const supplements = supplementalAdapters.get(id)?.filter(report => report.snapshot !== false) ?? []
    const credential = id === 'upstash' ? upstashCredentials : credentials
    const expectedRequests = [url]
    if(id==='deepseek')expectedRequests.push('https://api.deepseek.com/models','https://api.deepseek.com/files?limit=1000&order=asc')
    if(id==='resend') for(const dimensions of ['period','period,domain']){
      const query=new URLSearchParams({start_date:'2026-11-28',end_date:'2026-11-28',timezone:'UTC',granularity:'daily',dimensions})
      expectedRequests.push('https://api.resend.com/emails/metrics?'+query)
    }
    for (const report of supplements) {
      const manifest = findProvider(id)!
      const http = createProviderHttp(id === 'upstash' ? upstashResourceManifest(manifest) : manifest,report,credential,async input => {
        expectedRequests.push(String(input))
        return reply('',403)
      },undefined,asOf)
      await assert.rejects(http.get(),failure('unauthorized'))
    }
    const fetcher: typeof fetch = async(input, init) => {
      if (init?.redirect === 'manual' && new Headers(init?.headers).get(header) === expected) calls.push(String(input))
      return reply('private upstream text', 403)
    }
    await assert.rejects(collectProvider(id,credential,asOf,fetcher), failure('unauthorized'))
    assert.deepEqual(calls.sort(),id === 'openrouter' ? [url] : expectedRequests.sort())
  }
})
test('invalid fields, path segments and off-origin request plans fail before network', async () => {
  for (const args of [{...credentials, url:'https://wrong.invalid'}, {}, {apiKey:'bad\nheader'}]) {
    await assert.rejects(collectProvider('deepseek',args as Record<string,string>,asOf), failure('invalid_credentials'))
  }
  for (const databaseId of ['..', '/secret', 'x?y', '%2e', 'x#']) {
    await assert.rejects(collectProvider('upstash', {...upstashCredentials,databaseId},asOf), failure('invalid_credentials'))
  }
  assert.throws(()=>createProviderHttp(findProvider('deepseek')!, {path:'//elsewhere.invalid',auth:'bearer'},credentials,fetch), failure('invalid_manifest'))
})
test('an opaque page cursor can change only its opt-in query parameter', async () => {
  const route = {path:'/v2/billing/history?per_page=100',auth:'bearer'} as const
  const vultr = findProvider('vultr')!
  const requests: URL[] = []
  const upstream: typeof fetch = async input => {
    requests.push(new URL(String(input)))
    return reply('{}')
  }
  const token = 'ab+/=&per_page=1'
  const http = createProviderHttp(vultr,{...route,pageParameter:'cursor'},credentials,upstream)
  for (const invalid of ['', 'with space', 'line\nbreak', 'X'.repeat(2049), 2]) {
    await assert.rejects(http.get(invalid),failure('unsupported_cursor'))
  }
  await assert.rejects(createProviderHttp(vultr,route,credentials,upstream).get(token),failure('unsupported_cursor'))
  assert.equal(requests.length,0)
  await http.get()
  await http.get(token)
  assert.deepEqual(requests.map(url => [url.origin,url.pathname,[...url.searchParams]]),[
    ['https://api.vultr.com','/v2/billing/history',[['per_page','100']]],
    ['https://api.vultr.com','/v2/billing/history',[['per_page','100'],['cursor',token]]]
  ])
  const numbered = createProviderHttp(vultr,{...route,pageParameter:'page'},credentials,upstream)
  await assert.rejects(numbered.get('2'),failure('unsupported_cursor'))
  await numbered.get(2)
  assert.equal(requests.at(-1)?.searchParams.get('page'),'2')
})

test('Leaseweb invoice offsets start at zero and preserve the reviewed date window and request origin', async () => {
  const provider = findProvider('leaseweb')!
  const route = {path:'/invoices/v1/invoices?limit=100',auth:'x-lsw-auth',pageParameter:'offset',
    window:'previous_utc_month_invoice_dates'} as const
  const requests: URL[] = []
  const upstream: typeof fetch = async (input,init) => {
    requests.push(new URL(String(input)))
    assert.equal(new Headers(init?.headers).get('x-lsw-auth'),credentials.apiKey)
    return reply('{}')
  }
  const first = createProviderHttp(provider,route,credentials,upstream,undefined,asOf)
  for (const invalid of [-1,1.25,Number.MAX_SAFE_INTEGER+1,'100']) {
    await assert.rejects(first.get(invalid),failure('unsupported_cursor'))
  }
  assert.equal(requests.length,0)
  await first.get(0)
  await createProviderHttp(provider,route,credentials,upstream,undefined,asOf).get(100)
  assert.deepEqual(requests.map(url=>[url.origin,url.pathname,url.searchParams.get('limit'),url.searchParams.get('offset')]),[
    ['https://api.leaseweb.com','/invoices/v1/invoices','100','0'],
    ['https://api.leaseweb.com','/invoices/v1/invoices','100','100']
  ])
  for (const key of ['dateFrom','dateTo']) {
    assert.ok(requests[0]?.searchParams.get(key))
    assert.equal(requests[0]?.searchParams.get(key),requests[1]?.searchParams.get(key))
  }
})

test('Akamai Linode 429 carries the documented Unix reset fallback and invoice routes require a complete response', async () => {
  const linode = findProvider('linode')!
  const endpoint = {path:'/v4/account/invoices',auth:'bearer'} as const
  const deadline = Math.floor(Date.now()/1000) + 180
  const throttled = createProviderHttp(linode,endpoint,credentials,
    async () => new Response(null,{status:429,headers:{'X-RateLimit-Reset':String(deadline)}}))
  await assert.rejects(throttled.get(),{code:'rate_limited',retryAt:deadline*1000})
  for (const [provider,path] of [[linode,'/v4/account/invoices'],[findProvider('vultr')!,'/v2/billing/history']] as const) {
    const partial = createProviderHttp(provider,{...endpoint,path},credentials,async () => reply('{}',206))
    await assert.rejects(partial.get(),failure('invalid_response'))
  }
})

test('Hyperstack authenticates only reviewed account billing reads and rejects a continuation', async () => {
  const hyperstack = findProvider('hyperstack')!
  const approved = '/v1/billing/billing/usage?deleted=true'
  const read = (path: string, fetcher: typeof fetch) => createProviderHttp(hyperstack,{path,auth:'hyperstack'},credentials,fetcher).get()
  assert.deepEqual(await read(approved,async (input,init) => {
    assert.equal(String(input),'https://infrahub-api.nexgencloud.com'+approved)
    assert.equal(new Headers(init?.headers).get('api_key'),credentials.apiKey)
    return reply('{}')
  }),{})
  await assert.rejects(read(approved,async () => reply('{}',200,{link:'</next>; rel="next"'})),failure('invalid_response'))
  await assert.rejects(read('/v1/billing/billing/usage?deleted=true&offset=10',async () => assert.fail()),failure('invalid_manifest'))
})

test('timeout applies to fetch and to a stalled body', async () => {
  const endpoint = {path:'/user/balance',auth:'bearer'} as const
  const never: typeof fetch = () => new Promise(() => {})
  const stalled: typeof fetch = async () => new Response(new ReadableStream({start(){}}),{headers:{'content-type':'application/json'}})
  for (const fetcher of [never,stalled]) {
    const http = createProviderHttp(findProvider('deepseek')!,endpoint,credentials,fetcher,20)
    await assert.rejects(http.get(),failure('timeout'))
    await assert.rejects(http.get(),failure('unsupported_cursor'))
  }
})
test('non-success bodies, schema drift, unsafe exponents and malformed output are redacted',async () => {
  for (const [response,code] of [
    [reply('{"message":"private"}',401), 'unauthorized'],
    [reply('{"message":"private"}',429), 'rate_limited'],
    [reply('{"message":"private"}',500), 'upstream_error'],
    [reply('',302,{location:'https://elsewhere.invalid'}), 'upstream_error'],
    [reply('[]'), 'invalid_response'],
    [reply('{"data":{}}'), 'invalid_response'],
    [reply('{"error":{"message":"private"}}'), 'invalid_response'],
    [reply('{invalid}'), 'invalid_response'],
    [reply('{"data":{"total_credits":1e10000,"total_usage":1}}'), 'invalid_response'],
    [reply('private',200,{'content-type':'text/html'}), 'invalid_response'],
    [reply(' '.repeat(maxResponseBytes+1)), 'response_too_large'],
    [reply('{}',200,{'content-length':String(maxResponseBytes+1)}), 'response_too_large']
  ] as const) {
    await assert.rejects(collectProvider('openrouter',credentials,asOf,async()=>response),failure(code))
  }
  await assert.rejects(collectProvider('openrouter',credentials,asOf,async()=>{ throw Error('private network error') }),failure('upstream_error'))
})
test('decimal normalizes exponents without floating point conversion', () => {
  assert.equal(decimal(parseLosslessJson('9.007199254740993000001e15')), '9007199254740993.000001')
  assert.equal(decimal(parseLosslessJson('1.23e-6')), '0.00000123')
  assert.equal(decimal('-0.0'), '0')
  assert.throws(()=>decimal('0.1',true),failure('invalid_response'))
})

test('SDK discovery and validation read the bound context and reject unsupported cursors', async () => {
  const {findPlugin} = await import('../src/index.ts')
  const plugin = findPlugin('digitalocean')!
  const ctx = {now:asOf, resourceId:'account', http:{get:async () => ({account_balance:'1'})}}
  assert.deepEqual(await plugin.validate(ctx), {ok:true})
  assert.deepEqual(await plugin.discover(ctx), {capabilities:['balance'],resources:[{id:'account',coverage:'account'}]})
  await assert.rejects(plugin.collect(ctx,'snapshot','unknown'), failure('unsupported_cursor'))
  await assert.rejects(plugin.discover(ctx,'unknown'),failure('unsupported_cursor'))
  await assert.rejects(plugin.collect(ctx,'other'), failure('invalid_manifest'))
})
test('declarative selectors permit only static own-property paths', async () => {
  const {readDecimalFields} = await import('../../plugin-sdk/src/index.ts')
  const row = {record:{amount:'1.01'}}
  assert.deepEqual(readDecimalFields(row,[{id:'amount',path:['record','amount']}]), [['amount','1.01']])
  assert.throws(()=>readDecimalFields(row,[{id:'x',path:['constructor']}]),failure('invalid_manifest'))
  assert.throws(()=>readDecimalFields(row,[{id:'x',path:['missing']}]),failure('invalid_response'))
})
