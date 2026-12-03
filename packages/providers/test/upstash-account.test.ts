import assert from 'node:assert/strict'
import test from 'node:test'
import {collectUpstashResourcePage,findProvider,listUpstashResources} from '../src/index.ts'

const manifest = findProvider('upstash')!
const credentials = {email:'sample@example.test',apiKey:'fixture-key'}
const at = '2026-11-30T12:00:00Z'
const reply = (body: unknown) => Response.json(body)

// Synthetic examples matching the Upstash List Databases response structure.
// https://upstash.com/docs/devops/developer-api/redis/list_databases (2026-11-30)
test('Upstash account discovery needs only email and key and returns safe, stable inventory', async () => {
  assert.deepEqual(manifest.fields.map(field => field.id),['email','apiKey'])
  const resources = await listUpstashResources(manifest,{...credentials,databaseId:'legacy'},at,async (url,init) => {
    assert.equal(String(url),'https://api.upstash.com/v2/redis/databases')
    assert.equal(init?.method,'GET')
    return reply([{database_id:'z',database_name:'Other',password:'unexposed',endpoint:'private.invalid'},
      {database_id:'a',database_name:'Sample',rest_token:'unexposed'}])
  })
  assert.deepEqual(resources,[{id:'redis/a',name:'Sample'},{id:'redis/z',name:'Other'}])
  assert.deepEqual(await listUpstashResources(manifest,credentials,at,async () => reply([])),[])
  for (const ids of [['a','a'],['bad/id']]) {
    await assert.rejects(listUpstashResources(manifest,credentials,at,async () => reply(ids.map(database_id => ({database_id,database_name:'name'})))),
      {code:'invalid_response'})
  }
})

test('database failures stay scoped, and successful zero readings survive', async () => {
  const page = await collectUpstashResourcePage(manifest,credentials,['redis/a','redis/b'],at,{fetcher:async input => {
    const url = new URL(String(input))
    if (['/v2/qstash/users','/v2/vector/index','/v2/search'].includes(url.pathname)) return reply([])
    if (url.pathname.endsWith('/b')) return new Response(null,{status:403})
    return url.pathname.includes('/stats/') ? reply({daily_net_commands:0}) : reply({database_id:'a',db_max_clients:5})
  }})
  assert.equal(page.error,'unauthorized')
  assert.deepEqual(page.sources,[{id:'redis/a',status:'available'},{id:'redis/b',status:'unavailable',error:'unauthorized'}])
  assert.deepEqual(page.observations.map(point => [point.resourceId,point.metricId,point.value]),[
    ['redis/a','upstash.daily_commands','0'],['redis/a','upstash.client_limit','5']
  ])
})

test('history uses the requested UTC day for each database and skips expired partitions', async () => {
  const ids = ['redis/a','redis/b']
  const fetcher: typeof fetch = async input => {
    assert.match(String(input),/\/v2\/redis\/stats\/[ab]\?period=7d$/)
    return reply({dailyrequests:[{x:'2026-11-28T00:00:00Z',y:3},{x:'2026-11-29T00:00:00Z',y:9}]})
  }
  const page = await collectUpstashResourcePage(manifest,credentials,ids,at,{date:'2026-11-28',fetcher})
  assert.deepEqual(page.observations.map(point => [point.resourceId,point.value,point.observedAt]),
    ids.map(id => [id,'3','2026-11-30T12:00:00.000Z']))
  const expired = await collectUpstashResourcePage(manifest,credentials,ids,at,{date:'2025-01-01',fetcher:async () => assert.fail()})
  assert.deepEqual(expired.observations,[])
  await assert.rejects(collectUpstashResourcePage(manifest,credentials,['redis/../b'],at,{fetcher:async () => assert.fail()}))
})

test('a database retry deadline survives partial and full rate limits', async () => {
  const page = await collectUpstashResourcePage(manifest,credentials,['redis/a','redis/b'],at,{fetcher:async input => {
    if (String(input).endsWith('/a?period=1h')) return reply({daily_net_commands:2})
    const retry = String(input).includes('/b?') ? 'Wed, 02 Dec 2026 00:00:00 GMT' : 'Tue, 01 Dec 2026 00:00:00 GMT'
    return new Response(null,{status:429,headers:{'Retry-After':retry}})
  }})
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,Date.parse('2026-12-02T00:00:00Z'))
  assert.deepEqual(page.sources?.map(s => s.status),['available','unavailable'])
})

test('Redis stats select the latest reported sample in the requested hour, preserving zero and its timestamp', async () => {
  const page = await collectUpstashResourcePage(manifest,credentials,['redis/a'],at,{fetcher:async input =>
    String(input).includes('/stats/') ? reply({
      total_monthly_script_requests:0,
      rest_conn_count:[{x:'2026-11-30T12:00:00Z',y:3}],
      connection_count:[{x:'2026-11-30 11:57:30.123456789 +0000 UTC',y:0},{x:'2026-11-30T11:30:00Z',y:8}],
      keyspace:[{x:'2026-11-30T10:59:59Z',y:12},{x:'2026-11-30T12:01:00Z',y:20}]
    }) : reply({database_id:'a'})})
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(p => [p.metricId,p.value,p.providerUpdatedAt,p.periodStart]),[
    ['upstash.connections','0','2026-11-30T11:57:30.123Z',undefined],
    ['upstash.rest_connections','3','2026-11-30T12:00:00.000Z',undefined]
  ])
})

test('unusable optional Redis samples leave the other snapshot measurements intact', async () => {
  const page = await collectUpstashResourcePage(manifest,credentials,['redis/a'],at,{fetcher:async input =>
    String(input).includes('/stats/') ? reply({daily_net_commands:7,connection_count:{},
      rest_conn_count:[{x:'bad timestamp',y:1}],keyspace:[{x:at,y:'not a number'},{x:'2026-11-30T11:55:00Z',y:12}]
    }) : reply({database_id:'a'})})
  assert.deepEqual(page.observations.map(p => [p.metricId,p.value]),[['upstash.daily_commands','7'],['upstash.keys','12']])
})

test('snapshot and history cursors cover all database IDs across pages of four', async () => {
  const {syncProviderPage} = await import('../src/index.ts')
  const productCalls: string[] = []
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input))
    if (['/v2/search/stats','/v2/vector/index/stats'].includes(url.pathname)) {
      productCalls.push(url.pathname)
      return new Response(null,{status:403})
    }
    const id = url.pathname.split('/').at(-1)
    if (id === 'databases') return reply(['e','a','c','d','b'].map(database_id => ({database_id,database_name:database_id})))
    if (url.pathname.includes('/stats/')) return reply(url.searchParams.get('period') === '7d'
      ? {dailyrequests:[{x:'2026-11-28T00:00:00Z',y:3}]} : {daily_net_commands:1})
    return reply({database_id:id})
  }
  for (const request of [{kind:'snapshot' as const},{kind:'history' as const,date:'2026-11-28'}]) {
    const first = await syncProviderPage('upstash',credentials,{...request,observedAt:at},fetcher)
    assert.equal(first.nextCursor,'redis/d')
    if (request.kind === 'snapshot') assert.equal(first.error,'unauthorized')
    const last = await syncProviderPage('upstash',credentials,{...request,observedAt:at,cursor:first.nextCursor},fetcher)
    assert.equal(last.nextCursor,undefined)
    assert.deepEqual([...first.observations,...last.observations].map(row => row.resourceId),['redis/a','redis/b','redis/c','redis/d','redis/e'])
  }
  assert.deepEqual(productCalls.sort(),['/v2/search/stats','/v2/vector/index/stats'])
})
