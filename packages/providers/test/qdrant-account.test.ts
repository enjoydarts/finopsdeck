import assert from 'node:assert/strict'
import test from 'node:test'
import {collectQdrantAccountReports,collectQdrantResourcePage,findProvider,listQdrantResources,syncProviderPage} from '../src/index.ts'
const accountUuid = '86abe6a1-4671-4d24-86a8-c4bddda985b3'
const one = 'acd34433-f919-463b-9371-d91159d00db9'
const two = '56cf7f7b-1f17-41d8-a447-8d3e654d53c3'
const at = '2026-11-30T15:00:00.000Z'
const account = {apiKey:'fixture-key',accountUuid}
const manifest = findProvider('qdrant')!

test('account inventory follows only the reviewed ListClusters cursor and excludes cluster connection details', async () => {
  assert.deepEqual(manifest.fields.map(f => f.id),['accountUuid','apiKey'])
  const calls: URL[] = []
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input))
    calls.push(url)
    assert.equal(url.pathname,'/api/cluster/v1/accounts/' + accountUuid + '/clusters')
    const next = url.searchParams.has('page_token')
    return Response.json({items:[{id:next ? two : one,accountId:accountUuid,name:'Test',endpoint:'private.invalid'}],
      ...(!next ? {nextPageToken:'opaque+/='} : {})})
  }
  const first = await listQdrantResources(manifest,account,at,fetcher)
  assert.deepEqual(first,{resources:[{id:'cluster/' + one,name:'Test'}],nextCursor:'opaque+/='})
  assert.deepEqual(await listQdrantResources(manifest,account,at,fetcher,first.nextCursor),
    {resources:[{id:'cluster/' + two,name:'Test'}]})
  assert.equal(calls[1]!.searchParams.get('page_token'),'opaque+/=')
  await assert.rejects(listQdrantResources(manifest,account,at,async () => Response.json({items:[{id:one,accountId:two,name:'Test'}]})),{code:'invalid_response'})
})

test('cluster batches never read account meters and account months are fetched once', async () => {
  const calls: string[] = []
  const fetcher: typeof fetch = async input => {
    const path = new URL(String(input)).pathname
    calls.push(path)
    if (path.includes('/meterings')) return Response.json({items:[{year:2026,month:11,amountMillicents:'100000',currency:'USD'}]})
    return Response.json({})
  }
  const ids = [one,two].map(id => 'cluster/' + id)
  const page = await collectQdrantResourcePage(manifest,account,ids,at,{fetcher})
  assert.equal(page.observations.length,0)
  assert.equal(calls.length,4)
  assert.ok(calls.every(path => path.startsWith('/api/monitoring/v1/')))
  const metering = await collectQdrantAccountReports(manifest,account,at,{fetcher})
  assert.deepEqual(metering.observations.map(row => [row.resourceId,row.value]),[['account/' + accountUuid,'1']])
  assert.equal(calls.filter(path => path.endsWith('/meterings')).length,1)
  await collectQdrantAccountReports(manifest,account,at,{date:'2026-11-15',fetcher:async () => assert.fail()})
  const history = await collectQdrantAccountReports(manifest,account,'2026-12-01T12:00:00Z',{date:'2026-11-30',fetcher})
  assert.equal(history.observations[0]?.periodStart,'2026-11-01T00:00:00.000Z')
})

test('paged snapshots read account meters on the first page even if the cluster list is empty', async () => {
  const routes: string[] = []
  const page = await syncProviderPage('qdrant',account,{kind:'snapshot',observedAt:at},async url => {
    const path = new URL(String(url)).pathname
    routes.push(path)
    return Response.json(path.endsWith('/meterings') ? {items:[{year:2026,month:11,amountMillicents:0,currency:'USD'}]} : {})
  })
  assert.deepEqual(page.resources,[])
  assert.equal(page.observations[0]?.value,'0')
  assert.equal(routes.length,3)
})

test('all-page collector walks each cluster page but does not duplicate account billing', async () => {
  const {collectProvider} = await import('../src/index.ts')
  let inventories = 0
  let metering = 0
  const points = await collectProvider('qdrant',account,at,async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/clusters')) {
      inventories++
      const id = url.searchParams.has('page_token') ? two : one
      return Response.json({items:[{id,accountId:accountUuid,name:'Cluster'}],...(id === one ? {nextPageToken:'next'} : {})})
    }
    if (url.pathname.endsWith('/meterings')) {
      metering++
      return Response.json({items:[{year:2026,month:11,currency:'USD',amountMillicents:'100000'}]})
    }
    if (url.pathname.endsWith('/usage-metrics')) return Response.json({disk:[{timestamp:at,value:1}]})
    return Response.json({})
  })
  assert.equal(inventories,2)
  assert.equal(metering,1)
  assert.deepEqual(points.map(point => point.resourceId),['cluster/' + one,'account/' + accountUuid,'cluster/' + two])
})
