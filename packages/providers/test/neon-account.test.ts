import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderPage,findProvider,syncProviderPage} from '../src/index.ts'
import {collectNeonResourcePage,listNeonResources} from '../src/neon-account.ts'

const asOf = '2026-11-30T16:00:00.000Z'
const credentials = {apiKey:'fixture-neon-key',organizationId:'org-example-456'}
const manifest = () => findProvider('neon')!
const response = (value:unknown) => Response.json(value)
const project = (id:string, name = id) => ({id,name,org_id:credentials.organizationId})
function usage(projectId:string, day:string, amount:number) {
  const start = day + 'T00:00:00.000Z'
  const end = new Date(Date.parse(start) + 86_400_000).toISOString()
  return {project_id:projectId,periods:[{consumption:[{
    timeframe_start:start,timeframe_end:end,metrics:[{metric_name:'compute_unit_seconds',value:amount}]
  }]}]}
}

test('Neon discovers each organization project across bounded inventory pages and scopes bulk usage results', async () => {
  assert.deepEqual(manifest().fields.map(field => field.id),['organizationId','apiKey'])
  const queries: string[][] = []
  const cursor = 'resume+/=cursor'
  const fetcher: typeof fetch = async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://console.neon.tech')
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer ' + credentials.apiKey)
    if (url.pathname === '/api/v2/projects') {
      assert.equal(url.searchParams.get('org_id'),credentials.organizationId)
      if (url.searchParams.has('cursor')) {
        assert.equal(url.searchParams.get('cursor'),cursor)
        return response({projects:[project('third-project','Third')],pagination:{}})
      }
      return response({projects:[project('first-project','First'),project('second-project','Second')],pagination:{cursor}})
    }
    if (url.pathname === '/api/v2/consumption_history/v2/projects') {
      const ids = url.searchParams.get('project_ids')!.split(',')
      queries.push(ids)
      assert.equal(url.searchParams.get('org_id'),credentials.organizationId)
      assert.equal(url.searchParams.get('from'),'2026-11-29T00:00:00.000Z')
      assert.equal(url.searchParams.get('to'),'2026-11-30T00:00:00.000Z')
      return response({projects:[...ids].reverse().map(id => usage(id,'2026-11-29',id === 'first-project' ? 0 : 7))})
    }
    return response({project:{...project(url.pathname.split('/').at(-1)!),synthetic_storage_size:17}})
  }
  // The application's sync entry point upgrades saved single-project connections to the full organization.
  const first = await syncProviderPage('neon',{...credentials,projectId:'legacy-project'}, {kind:'snapshot',observedAt:asOf},fetcher)
  const next = await collectProviderPage('neon',credentials,asOf,first.nextCursor,fetcher)
  assert.deepEqual(first.resources,[{id:'project/first-project',name:'First'},{id:'project/second-project',name:'Second'}])
  assert.equal(first.nextCursor,cursor)
  assert.deepEqual(next.resources,[{id:'project/third-project',name:'Third'}])
  assert.equal(next.nextCursor,undefined)
  assert.deepEqual(queries,[['first-project','second-project'],['third-project']])
  assert.deepEqual([...first.observations,...next.observations].filter(point => point.metricId === 'neon.compute_unit_seconds')
    .map(point => [point.resourceId,point.value,point.coverage]).sort(),[
    ['project/first-project','0','resource'],['project/second-project','7','resource'],['project/third-project','7','resource']
  ])
})

test('eligible Neon usage fields remain scoped when Free-plan consumption endpoints are denied', async () => {
  const page = await collectProviderPage('neon',credentials,asOf,undefined,async input => {
    const path = new URL(String(input)).pathname
    if (path === '/api/v2/projects') return response({projects:[project('one')]})
    if (path === '/api/v2/projects/one') return response({project:{...project('one'),synthetic_storage_size:0}})
    return new Response(null,{status:403})
  })
  assert.deepEqual(page.observations.map(point => [point.resourceId,point.metricId,point.value]),[
    ['project/one','neon.current_synthetic_storage_bytes','0']
  ])
  assert.deepEqual(page.sources?.find(source => source.id === 'consumption'),{id:'consumption',status:'unavailable',error:'unauthorized'})
})

test('selected Neon history uses one exact daily query for multiple projects and checks response scope', async () => {
  const ids = ['project/one','project/two']
  const query = (projectIds: string[]): typeof fetch => async input => {
    const url = new URL(String(input))
    assert.equal(url.pathname,'/api/v2/consumption_history/v2/projects')
    assert.equal(url.searchParams.get('project_ids'),'one,two')
    assert.equal(url.searchParams.get('from'),'2026-11-20T00:00:00.000Z')
    assert.equal(url.searchParams.get('to'),'2026-11-21T00:00:00.000Z')
    return response({projects:projectIds.map((id,i) => usage(id,'2026-11-20',i))})
  }
  const page = await collectNeonResourcePage(manifest(),credentials,ids,asOf,{date:'2026-11-20',fetcher:query(['two','one'])})
  assert.deepEqual(page.observations.map(point => [point.resourceId,point.observedAt]),[['project/two',asOf],['project/one',asOf]])
  const invalid = await collectNeonResourcePage(manifest(),credentials,ids,asOf,{date:'2026-11-20',fetcher:query(['three'])})
  assert.deepEqual(invalid.observations,[])
  assert.equal(invalid.error,'invalid_response')
})

test('Neon rejects repeated cursors, wrong organizations, and timed-out inventory before treating it as complete', async () => {
  for (const inventory of [
    {projects:[project('one')],pagination:{cursor:'again'}},
    {projects:[{...project('one'),org_id:'org-elsewhere'}]},
    {projects:[project('one'),project('one')]}
  ]) await assert.rejects(listNeonResources(manifest(),credentials,asOf,async () => response(inventory),'again'),{code:'invalid_response'})
  await assert.rejects(listNeonResources(manifest(),credentials,asOf,async () => response({projects:[],unavailable_project_ids:['two']})),
    {code:'upstream_error'})
})
