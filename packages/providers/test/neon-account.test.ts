import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {collectNeonFreeOrganization,collectProviderHistory,collectProviderPage,findProvider,syncProviderPage} from '../src/index.ts'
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
    return response({project:{...project(url.pathname.split('/').at(-1)!),history_retention_seconds:17}})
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
    if (path === '/api/v2/projects/one') return response({project:{...project('one'),history_retention_seconds:0}})
    return new Response(null,{status:403})
  })
  assert.deepEqual(page.observations.map(point => [point.resourceId,point.metricId,point.value]),[
    ['project/one','neon.history_retention_seconds','0']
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

test('Neon inventory ends on an empty page even when Neon echoes the previous cursor', async () => {
  const list = await listNeonResources(manifest(),credentials,asOf,async () =>
    response({projects:[],pagination:{cursor:'last-seen'}}),'last-seen')
  assert.deepEqual(list,{resources:[]})
})

test('Neon history retains raw child branch-hours including the plan allowance', async () => {
  const page = await collectNeonResourcePage(manifest(),credentials,['project/one'],asOf,{
    date:'2026-11-20',fetcher:async () => {
      const row = usage('one','2026-11-20',288)
      row.periods[0]!.consumption[0]!.metrics[0]!.metric_name = 'extra_branches_month'
      return response({projects:[row]})
    }
  })
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value,point.unit]),
    [['neon.extra_branches_month','288','branch_hours']])
})

test('Neon skips expired complete UTC days and accepts the exact 60-day boundary', async () => {
  const day = '2026-10-01'
  let reads = 0
  const fetcher: typeof fetch = async () => {
    reads++
    return response({projects:[usage('one',day,1)]})
  }
  const expired = await collectNeonResourcePage(manifest(),credentials,['project/one'],asOf,{date:day,fetcher})
  assert.deepEqual(expired,{observations:[]})
  assert.equal(reads,0)
  const first = await collectNeonResourcePage(manifest(),credentials,['project/one'],'2026-11-30T00:00:00Z',{date:day,fetcher})
  assert.equal(first.observations[0]?.value,'1')
  assert.equal(reads,1)
})

test('Neon retains successful gauges and the latest retry deadline from rate-limited requests', async () => {
  const later = 'Sat, 01 Dec 2029 08:01:30 GMT'
  const page = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two'],asOf,{
    fetcher:async input => {
      const path = new URL(String(input)).pathname
      if (path.endsWith('/two')) return response({project:{...project('two'),history_retention_seconds:7}})
      return new Response(null,{status:429,headers:{'Retry-After':path.endsWith('/one') ? later : 'Sat, 01 Dec 2029 08:00:00 GMT'}})
    }
  })
  assert.deepEqual(page.observations.map(point => point.value),['7'])
  assert.equal(page.error,'rate_limited')
  assert.equal(page.retryAt,Date.parse(later))
})

test('Neon unit correction preserves exact raw values in current and historical readings on replay', () => {
  const db = new DatabaseSync(':memory:')
  const migration = (name: string) => readFileSync(new URL('../../db/migrations/' + name + '.sql',import.meta.url),'utf8')
  try {
    db.exec(migration('0001_initial'))
    db.exec("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES ('c','neon','Neon','connected','2026-01-01',0)")
    for (const table of ['observations','metric_current']) db.exec(`INSERT INTO ${table}
      (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,observed_at)
      VALUES ('c','project/one','neon.extra_branches_month','period_total','9007199254740993','branch_months','api','actual','resource','complete','2026-01-01')`)
    for (let i = 0; i < 2; i++) db.exec(migration('0025_neon_branch_hours'))
    for (const table of ['observations','metric_current']) {
      const row = db.prepare('SELECT unit,value FROM ' + table).get()
      assert.deepEqual({...row},{unit:'branch_hours',value:'9007199254740993'})
    }
  } finally { db.close() }
})

test('a paid-history 403 is expected only with matching Free plan evidence', async () => {
  for (const [status,subscription,expected] of [[403,'free_v2',true],[403,'free_v3',true],[401,'free_v3',false],[403,'scale_v3',false]] as const) {
    const paths: string[] = []
    const page = await collectNeonResourcePage(manifest(),credentials,['project/one'],asOf,{fetcher:async input => {
      const path = new URL(String(input)).pathname
      paths.push(path)
      if (path.endsWith('/one')) return response({project:{...project('one'),owner:{subscription_type:subscription},history_retention_seconds:0}})
      return new Response(null,{status})
    }})
    assert.equal(paths.length,2)
    assert.equal(page.observations[0]?.value,'0')
    assert.equal(page.error,expected ? undefined : 'unauthorized')
    assert.deepEqual(page.sources?.[0],expected
      ? {id:'consumption',status:'unavailable',restriction:'plan_required'}
      : {id:'consumption',status:'unavailable',error:'unauthorized'})
  }
})

test('Neon checks organization plan once after an ambiguous history 403 and verifies its identity', async () => {
  for (const [id,plan,restricted] of [[credentials.organizationId,'free',true],[credentials.organizationId,'scale',false],
    [credentials.organizationId,'unrecognized-plan',false],['different-org','free',false]] as const) {
    let lookups = 0
    const page = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two'],asOf,{
      date:'2026-11-20',fetcher:async input => {
        const path = new URL(String(input)).pathname
        if (path.endsWith('/organizations/' + credentials.organizationId)) {
          lookups++
          return response({id,plan})
        }
        return new Response(null,{status:403})
      }
    })
    assert.equal(lookups,1)
    assert.deepEqual(page.observations,[])
    assert.equal(page.sources?.[0]?.restriction,restricted ? 'plan_required' : undefined)
    assert.equal(page.error,restricted ? undefined : 'unauthorized')
  }
})

test('a confirmed Free organization leaves independent project failures visible', async () => {
  const page = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two'],asOf,{fetcher:async input => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/one')) return response({project:{...project('one'),owner:{subscription_type:'free_v3'},history_retention_seconds:12}})
    if (path.endsWith('/two')) return new Response(null,{status:503})
    return new Response(null,{status:403})
  }})
  assert.equal(page.error,'upstream_error')
  assert.equal(page.observations[0]?.value,'12')
})

test('Neon snapshot including inventory and plan confirmation stays within its request budget', async () => {
  let requests = 0
  const page = await collectProviderPage('neon',credentials,asOf,undefined,async input => {
    requests++
    const url = new URL(String(input))
    if (url.pathname === '/api/v2/projects') {
      const entries = ['one','two','three','four'].slice(0,Number(url.searchParams.get('limit')))
      return response({projects:entries.map(id => project(id))})
    }
    if (url.pathname.endsWith('/organizations/' + credentials.organizationId)) return response({id:credentials.organizationId,plan:'free'})
    if (url.pathname.includes('/consumption_history/')) return new Response(null,{status:403})
    return response({project:{...project(url.pathname.split('/').at(-1)!),history_retention_seconds:1}})
  })
  assert.ok(requests <= manifest().jobs[0]!.maxRequests)
  assert.ok(page.observations.length > 0)
  assert.equal(page.error,undefined)
})

test('Neon follows Consumption V2 cursors without changing the project, metric, or UTC date filters', async () => {
  const urls: URL[] = []
  const ids = ['project/one','project/two','project/three','project/four']
  const cursor = 'next+/?&part=1'
  const result = await collectNeonResourcePage(manifest(),credentials,ids,asOf,{
    date:'2026-11-20',fetcher:async input => {
      const url = new URL(String(input))
      urls.push(url)
      const select = url.searchParams.get('cursor')
      assert.equal(select,urls.length===1 ? null : cursor)
      return select === null
        ? response({projects:[usage('two','2026-11-20',0),usage('one','2026-11-20',1)],pagination:{cursor}})
        : response({projects:[usage('three','2026-11-20',2),usage('four','2026-11-20',3)],pagination:{cursor:'after-last'}})
    }
  })
  assert.equal(result.error,undefined)
  assert.deepEqual(result.sources,[{id:'consumption',status:'available'}])
  assert.deepEqual(result.observations.map(row=>[row.resourceId,row.value]),[
    ['project/two','0'],['project/one','1'],['project/three','2'],['project/four','3']
  ])
  assert.equal(urls.length,2)
  for (const url of urls) {
    assert.equal(url.origin,'https://console.neon.tech')
    assert.equal(url.searchParams.get('org_id'),credentials.organizationId)
    assert.equal(url.searchParams.get('project_ids'),'one,two,three,four')
    assert.equal(url.searchParams.get('granularity'),'daily')
    assert.equal(url.searchParams.get('from'),'2026-11-20T00:00:00.000Z')
    assert.equal(url.searchParams.get('to'),'2026-11-21T00:00:00.000Z')
    assert.equal(url.searchParams.get('metrics'),urls[0]!.searchParams.get('metrics'))
    assert.equal(url.searchParams.get('metrics')?.split(',').length,20)
  }
})

test('Neon keeps previously verified project readings on short, invalid, or rate-limited continuation', async () => {
  const retryAt = 'Sat, 01 Dec 2029 08:01:30 GMT'
  for (const [expected, continuation] of [
    ['upstream_error',()=>response({projects:[]})],
    ['unauthorized',()=>new Response(null,{status:403})],
    ['rate_limited',()=>new Response(null,{status:429,headers:{'Retry-After':retryAt}})],
    ['invalid_response',()=>response({projects:[usage('one','2026-11-20',99)]})],
    ['invalid_response',()=>response({projects:[usage('two','2026-11-20',99)],pagination:{cursor:'next'}})]
  ] as const) {
    let reads = 0
    const result = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two','project/three'],asOf,{
      date:'2026-11-20',fetcher:async () => ++reads===1
        ? response({projects:[usage('one','2026-11-20',0)],pagination:{cursor:'next'}}) : continuation()
    })
    assert.equal(reads,2)
    assert.equal(result.error,expected)
    assert.equal(result.retryAt,expected==='rate_limited' ? Date.parse(retryAt) : undefined)
    assert.deepEqual(result.observations.map(row=>[row.resourceId,row.value]),[['project/one','0']])
    assert.deepEqual(result.sources,[{id:'consumption',status:'unavailable',error:expected}])
  }
})

test('Neon marks missing projects and missing day buckets separately from valid empty metrics', async () => {
  const nonempty = usage('one','2026-11-20',0)
  const empty = usage('two','2026-11-20',0)
  empty.periods[0]!.consumption[0]!.metrics = []
  for (const [projects,status,error] of [
    [[nonempty,empty],'available',undefined],
    [[nonempty,{project_id:'two',periods:[]}],'unavailable','upstream_error'],
    [[nonempty],'unavailable','upstream_error'],
    [[],'no_data',undefined]
  ] as const) {
    const result = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two'],asOf,{
      date:'2026-11-20',fetcher:async () => response({projects})
    })
    assert.equal(result.error,error)
    assert.equal(result.sources?.[0]?.status,status)
    assert.deepEqual(result.observations.map(row=>[row.resourceId,row.value]),projects.length ? [['project/one','0']] : [])
  }
})

test('Neon reports a degraded AI Gateway source while keeping independent project metrics', async () => {
  const row = usage('one','2026-11-20',17)
  row.periods[0]!.consumption[0]!.metrics.push({metric_name:'ai_gateway_input_tokens',value:0})
  const page = await collectNeonResourcePage(manifest(),credentials,['project/one'],asOf,{
    date:'2026-11-20',fetcher:async () => response({projects:[row],degraded_sources:['ai_gateway']})
  })
  assert.equal(page.error,'upstream_error')
  assert.deepEqual(page.sources,[{id:'consumption',status:'unavailable',error:'upstream_error'}])
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value]),[['neon.compute_unit_seconds','17']])
})

test('a Neon snapshot with short consumption pages does not exceed the six-read job budget', async () => {
  let reads = 0
  let page = 0
  const result = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two','project/three','project/four'],asOf,{
    fetcher:async input => {
      reads++
      const path = new URL(String(input)).pathname
      if (path.includes('/consumption_history/')) {
        page++
        return response({projects:[usage(page===1 ? 'one' : 'two','2026-11-29',page)],pagination:{cursor:'continue-'+page}})
      }
      return response({project:{...project(path.split('/').at(-1)!),history_retention_seconds:1}})
    }
  })
  assert.equal(reads,6)
  assert.equal(result.error,'upstream_error')
  assert.equal(result.observations.length,6)
})

test('Neon history rejects a sub-millisecond mismatch in the UTC day bounds', async () => {
  const row = usage('one','2026-11-20',12)
  row.periods[0]!.consumption[0]!.timeframe_end = '2026-11-21T00:00:00.000001Z'
  const result = await collectNeonResourcePage(manifest(),credentials,['project/one'],asOf,{
    date:'2026-11-20',fetcher:async () => response({projects:[row]})
  })
  assert.equal(result.error,'invalid_response')
  assert.deepEqual(result.observations,[])
})

test('deprecated Neon storage placeholders do not replace measured usage or a real zero', async () => {
  const result = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two'],asOf,{
    fetcher:async input => {
      const path = new URL(String(input)).pathname
      if (path.includes('/consumption_history/')) return response({projects:[]})
      if (path.endsWith('/two')) return new Response(null,{status:503})
      return response({project:{...project('one'),synthetic_storage_size:0,data_storage_bytes_hour:0,history_retention_seconds:0,
        consumption_period_start:'2026-11-01T00:00:00Z',consumption_period_end:'2026-12-01T00:00:00Z'}})
    }
  })
  assert.deepEqual(result.observations.map(row=>[row.metricId,row.value]),[['neon.history_retention_seconds','0']])
  assert.deepEqual(result.refreshResourceMetrics,[{resourceId:'project/one',metricIds:[
    'neon.current_synthetic_storage_bytes','neon.billing_period_storage_byte_hours'
  ]}])
  assert.equal(result.error,'upstream_error')
})

test('Neon snapshot continuations use the scan day and retain the actual later observation time', async () => {
  const receivedAt = '2026-11-30T00:01:00.000Z'
  const result = await collectNeonResourcePage(manifest(),credentials,['project/one'],receivedAt,{
    scanStartedAt:'2026-11-29T23:59:00.000Z',fetcher:async input => {
      const url = new URL(String(input))
      if (!url.pathname.includes('/consumption_history/')) {
        return response({project:{...project('one'),consumption_period_start:'2026-11-30T00:00:00Z',
          consumption_period_end:'2026-12-30T00:00:00Z',compute_time_seconds:2}})
      }
      assert.equal(url.searchParams.get('from'),'2026-11-28T00:00:00.000Z')
      assert.equal(url.searchParams.get('to'),'2026-11-29T00:00:00.000Z')
      return response({projects:[usage('one','2026-11-28',7)]})
    }
  })
  assert.deepEqual(result.observations.map(row=>[row.metricId,row.periodStart,row.observedAt]),[
    ['neon.compute_unit_seconds','2026-11-28T00:00:00.000Z',receivedAt],
    ['neon.billing_period_compute_unit_seconds','2026-11-30T00:00:00.000Z',receivedAt]
  ])
})

test('when Neon returns every exact day bucket, omitted metric values do not make another partition incomplete', async () => {
  const rows = ['one','two'].map(id => usage(id,'2026-11-20',0))
  for (const row of rows) row.periods[0]!.consumption[0]!.metrics = []
  const result = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two'],asOf,{
    date:'2026-11-20',fetcher:async () => response({projects:rows})
  })
  assert.deepEqual(result.observations,[])
  assert.deepEqual(result.sources,[{id:'consumption',status:'available'}])
})

test('a legacy project-scoped Neon SDK call uses the same degraded-source validation', async () => {
  const scoped = {...credentials,projectId:'one'}
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/one')) return response({project:{...project('one'),history_retention_seconds:0}})
    const row = usage('one',url.searchParams.get('from')!.slice(0,10),17)
    row.periods[0]!.consumption[0]!.metrics.push({metric_name:'ai_gateway_input_tokens',value:0})
    return response({projects:[row],degraded_sources:['ai_gateway']})
  }
  const snapshot = await collectProviderPage('neon',scoped,asOf,undefined,fetcher)
  const history = await collectProviderHistory('neon',scoped,'2026-11-20',asOf,fetcher)
  assert.deepEqual(snapshot.observations.map(row=>row.metricId),['neon.compute_unit_seconds','neon.history_retention_seconds'])
  assert.deepEqual(history.observations.map(row=>row.metricId),['neon.compute_unit_seconds'])
  for (const result of [snapshot,history]) assert.equal(result.error,'upstream_error')
})

test('Neon keeps the actual native reset boundary when the project reports sub-millisecond precision',async()=>{
  const page = await collectNeonResourcePage(manifest(),credentials,['project/one'],asOf,{fetcher:async input=>{
    const url = new URL(String(input))
    if (url.pathname.endsWith('/one')) return response({project:{
      ...project('one'),compute_time_seconds:7200,
      consumption_period_start:'2026-11-01T00:00:00Z',
      consumption_period_end:'2026-12-01T01:00:00.000000001+01:00'
    }})
    return response({projects:[usage('one','2026-11-29',20)]})
  }})
  const current = page.observations.find(point=>point.metricId === 'neon.billing_period_compute_unit_seconds')
  assert.equal(current?.periodStart,'2026-11-01T00:00:00.000Z')
  assert.equal(current?.periodEnd,'2026-12-01T00:00:00.000000001Z')
  assert.equal(current?.resetAt,current?.periodEnd)
})

test('Neon confirms the current native Free plan with one scoped read and isolates an unavailable organization',async()=>{
  const org = {id:credentials.organizationId,plan:'free',managed_by:'console'}
  for (const [payload,plan] of [
    [org,'free'],[{...org,plan:'launch'},'other'],[{...org,managed_by:'vercel'},'other'],
    [{...org,id:'another-org'},'unconfirmed'],[{...org,managed_by:undefined},'unconfirmed'],
    [{...org,plan:'UNKNOWN'},'unconfirmed'],[{...org,plan:{toString:'free'}},'unconfirmed'],[new Response(null,{status:429}),'unconfirmed']
  ] as const) {
    const requests:{url:string;method:unknown;redirect:unknown}[] = []
    const result = await collectNeonFreeOrganization(manifest(),credentials,asOf,async(input,init)=>{
      requests.push({url:String(input),method:init?.method,redirect:init?.redirect})
      return payload instanceof Response ? payload : response(payload)
    })
    assert.deepEqual(requests,[{url:'https://console.neon.tech/api/v2/organizations/org-example-456',method:'GET',redirect:'manual'}])
    assert.deepEqual(result,{observations:[],neonFreeComputePlan:plan})
  }
})

const freeProject = {
  ...project('one'),owner:{subscription_type:'free_v3'},consumption_period_start:'2026-11-02T01:10:00.000000001+01:00',
  consumption_period_end:'2026-12-02T00:10:00.000000002Z',compute_time_seconds:0,
  active_time_seconds:36000,settings:{quota:{compute_time_seconds:7200}}
}
const freeReading = {subscription:'free_v3',periodStart:'2026-11-02T00:10:00.000000001Z',
  periodEnd:'2026-12-02T00:10:00.000000002Z',usedCuSeconds:'0',configuredLimitCuSeconds:'7200'}

test('Neon snapshots return independent detail receipts with actual weighted compute, native terms and separate quota',async()=>{
  for (const [override,reading] of [
    [{},freeReading],
    [{owner:{subscription_type:'free_v2'},settings:{quota:{compute_time_seconds:0}}},
      {...freeReading,subscription:'free_v2',configuredLimitCuSeconds:null}],
    [{settings:undefined},{...freeReading,configuredLimitCuSeconds:null}],
    [{compute_time_seconds:undefined},null],[{compute_time_seconds:'0'},null],[{compute_time_seconds:1.5},null],
    [{compute_time_seconds:-1},null],[{consumption_period_start:undefined},null],
    [{consumption_period_start:'2026-11-30T16:00:00.000000001Z'},null],[{consumption_period_end:asOf},null],
    [{org_id:undefined},null],[{org_id:'other-org'},null],[{id:'other-project'},null],
    [{owner_id:'org-different'},null],[{settings:{quota:{compute_time_seconds:'7200'}}},{...freeReading,configuredLimitCuSeconds:null}],
    [{owner:{subscription_type:'scale_v3'}},null],[{owner:{}},null]
  ] as const) {
    const result = await collectNeonResourcePage(manifest(),credentials,['project/one','project/two'],asOf,{
      fetcher:async input=>{
        const path = new URL(String(input)).pathname
        if (path.includes('consumption_history')) return response({projects:[usage('one','2026-11-29',11),usage('two','2026-11-29',22)]})
        if (path.endsWith('/two')) return new Response(null,{status:429})
        return response({project:{...freeProject,...override}})
      }
    })
    assert.deepEqual(result.neonFreeComputeProjects,[
      {resourceId:'project/one',observedAt:asOf,reading},{resourceId:'project/two',observedAt:asOf,reading:null}
    ])
    assert.deepEqual(result.observations.filter(p=>p.metricId==='neon.compute_unit_seconds').map(p=>p.value),['11','22'])
  }
})

test('invalid optional quota cannot supply a configured limit or erase a successful daily compute read',async()=>{
  const result = await collectNeonResourcePage(manifest(),credentials,['project/one'],asOf,{fetcher:async input=>
    new URL(String(input)).pathname.endsWith('/one')
      ? response({project:{...freeProject,settings:{quota:{compute_time_seconds:-5}}}})
      : response({projects:[usage('one','2026-11-29',11)]})})
  assert.equal(result.neonFreeComputeProjects?.length,1)
  assert.equal(result.neonFreeComputeProjects![0]!.reading?.configuredLimitCuSeconds ?? null,null)
  assert.deepEqual(result.observations.filter(p=>p.metricId==='neon.compute_unit_seconds').map(p=>p.value),['11'])
})

test('scan plan evidence prevents a second organization read on ambiguous 403s, and historical reads do not emit Free receipts',async()=>{
  for (const neonFreePlan of ['free','other','unconfirmed'] as const) {
    const paths:string[] = []
    const page = await collectNeonResourcePage(manifest(),credentials,['project/one'],asOf,{
      date:'2026-11-20',neonFreePlan,fetcher:async input=>{
        paths.push(new URL(String(input)).pathname)
        return new Response(null,{status:403})
      }
    })
    assert.deepEqual(paths,['/api/v2/consumption_history/v2/projects'])
    assert.equal(page.sources?.[0]?.restriction,neonFreePlan === 'free' ? 'plan_required' : undefined)
    assert.equal(page.neonFreeComputeProjects,undefined)
    assert.equal(page.neonFreeComputePlan,undefined)
  }
})
