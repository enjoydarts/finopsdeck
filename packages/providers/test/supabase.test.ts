import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { collectProvider } from '../src/index.ts'

const projectId = 'abcdefghijklmnopqrst'
const credentials = {projectId, apiKey:'fixture-scoped-personal-token'}
const now = '2026-11-30T05:00:00.000Z'
const timestamp = '2026-11-30T04:59:10.000Z'

test('reads one project disk sample and preserves reported used, available and total bytes', async () => {
  const body = await readFile(new URL('./fixtures/supabase.json', import.meta.url), 'utf8')
  let requests = 0
  const points = await collectProvider('supabase', credentials, now, async (url, init) => {
    requests++
    if (!String(url).endsWith('/config/disk/util')) return new Response(null,{status:403})
    assert.equal(String(url), 'https://api.supabase.com/v1/projects/' + projectId + '/config/disk/util')
    assert.equal(init?.method, 'GET')
    assert.equal(init?.body, undefined)
    assert.equal(init?.redirect, 'manual')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + credentials.apiKey)
    return new Response(body, {headers:{'content-type':'application/json'}})
  })
  assert.equal(requests, 6)
  assert.deepEqual(points.map(p => [p.metricId, p.value]), [
    ['supabase.filesystem_used_bytes','10737418240'],
    ['supabase.filesystem_available_bytes','12884901888'],
    ['supabase.filesystem_total_bytes','25769803776']
  ])
  for (const p of points) {
    assert.deepEqual([p.unit, p.kind, p.resourceId, p.coverage, p.observedAt, p.providerUpdatedAt, p.periodStart],
      ['bytes','gauge','project/' + projectId,'resource',now,timestamp,undefined])
  }
})

test('preserves zero, reserved space and integer precision above Number.MAX_SAFE_INTEGER', async () => {
  const points = await collectProvider('supabase', credentials, now, async () => new Response(
    '{"timestamp":"2026-11-30T04:00:00Z","metrics":{"fs_used_bytes":0,"fs_size_bytes":9007199254740993,"fs_avail_bytes":9007199254740991}}',
    {headers:{'content-type':'application/json'}}))
  assert.deepEqual(points.map(p => p.value), ['0','9007199254740991','9007199254740993'])
})

test('rejects incomplete, invalid and inconsistent samples', async () => {
  const metrics = {fs_used_bytes:4, fs_avail_bytes:5, fs_size_bytes:10}
  for (const payload of [
    {metrics}, {timestamp:'not-a-date',metrics}, {timestamp,metrics:null},
    ...[undefined, null, false, '0', -1, 1.5, 11].map(value => ({timestamp, metrics:{...metrics, fs_used_bytes:value}})),
    {timestamp,metrics:{...metrics,fs_avail_bytes:11}},
    {timestamp,metrics:{...metrics,fs_avail_bytes:undefined}},
    {timestamp,metrics:{...metrics,fs_size_bytes:undefined}}
  ]) {
    await assert.rejects(collectProvider('supabase', credentials, now, async () => Response.json(payload)), {code:'invalid_response'})
  }
})

test('rejects unsafe project references before attaching project credentials', async () => {
  for (const invalid of ['../another', 'project?token=test', 'a%2fb', 'https://example.org']) {
    await assert.rejects(collectProvider('supabase', {...credentials, projectId:invalid}, now,
      async () => assert.fail('Unexpected request')), {code:'invalid_credentials'})
  }
})

test('account inventory uses project refs and keeps disk samples separate across permission failures', async () => {
  const {findProvider,listSupabaseResources,collectSupabaseResourcePage} = await import('../src/index.ts')
  const manifest = findProvider('supabase')!
  assert.deepEqual(manifest.fields.map(field => field.id),['apiKey'])
  assert.ok(manifest.connections[0]?.scopes.includes('infra_disk_config_read'))
  const other = 'zyxwvutsrqponmlkjihg'
  const projects = await listSupabaseResources(manifest,credentials,now,async (url,init) => {
    if (String(url).endsWith('/organizations')) return new Response(null,{status:403})
    assert.equal(String(url),'https://api.supabase.com/v1/projects')
    assert.equal(init?.redirect,'manual')
    // Synthetic structural example from /docs/reference/api/v1-list-all-projects, checked 2026-11-30.
    return Response.json([{id:'uuid1',ref:projectId,name:'Analytics',database:{host:'private.invalid'}},
      {id:'uuid2',ref:other,name:'Other'}])
  })
  assert.deepEqual(projects,[{id:'project/' + projectId,name:'Analytics'},{id:'project/' + other,name:'Other'}])
  const page = await collectSupabaseResourcePage(manifest,credentials,projects.map(project => project.id),now,{fetcher:async url => {
    if (String(url).includes(other)) return new Response(null,{status:403})
    if (String(url).endsWith('/config/disk/util')) return Response.json({timestamp,metrics:{fs_used_bytes:0,fs_size_bytes:100,fs_avail_bytes:95}})
    if (String(url).includes('/analytics/')) return Response.json({result:[]})
    return new Response(null,{status:403})
  }})
  assert.equal(page.error,'unauthorized')
  assert.ok(page.sources?.some(s=>s.id==='project/'+projectId && s.status==='available'))
  assert.ok(page.sources?.some(s=>s.id==='project/'+other+'/supabase-disk-util' && s.error==='unauthorized'))
  assert.ok(page.observations.every(point => point.resourceId === 'project/' + projectId))
  assert.equal(page.observations[0]?.value,'0')
  await assert.rejects(listSupabaseResources(manifest,credentials,now,async () => new Response(null,{status:403})),{code:'unauthorized'})
  await assert.rejects(listSupabaseResources(manifest,credentials,now,async () => Response.json([{ref:'../another',name:'Bad'}])),{code:'invalid_response'})
})

test('rejects future disk samples, truncated HTTP bodies and duplicate JSON', async () => {
  for (const res of [
    Response.json({timestamp:'2030-01-01T00:00:00Z',metrics:{fs_used_bytes:1,fs_avail_bytes:1,fs_size_bytes:2}}),
    Response.json({timestamp,metrics:{fs_used_bytes:1,fs_avail_bytes:1,fs_size_bytes:2}},{status:206}),
    Response.json({timestamp,metrics:{fs_used_bytes:1,fs_avail_bytes:1,fs_size_bytes:2}},{headers:{'content-range':'bytes 0-12/34'}}),
    new Response('{"timestamp":"2026-11-30T04:59:10Z","metrics":{"fs_used_bytes":0,"fs_used_bytes":1,"fs_avail_bytes":1,"fs_size_bytes":2}}',{headers:{'content-type':'application/json'}})
  ]) {
    const {collectProviderPage}=await import('../src/index.ts')
    await assert.rejects(collectProviderPage('supabase',credentials,now,undefined,
      async url=>String(url).endsWith('/disk/util') ? res : new Response(null,{status:403})),{code:'invalid_response'})
  }
})

test('retains disk configuration, null autoscale settings and selected add-on counts independently', async () => {
  const page = await import('../src/index.ts').then(({collectProviderPage})=>collectProviderPage('supabase',credentials,now,undefined,async url => {
    const path = new URL(url.toString()).pathname
    if (path.endsWith('/config/disk')) return Response.json({attributes:{type:'gp3',size_gb:12,iops:3000,throughput_mibps:125},last_modified_at:timestamp})
    if (path.endsWith('/disk/autoscale')) return Response.json({growth_percent:50,min_increment_gb:null,max_size_gb:70})
    if (path.endsWith('/billing/addons')) return Response.json({selected_addons:[],available_addons:[{type:'compute_instance',variants:[]}]})
    return new Response(null,{status:403})
  }))
  assert.deepEqual(Object.fromEntries(page.observations.map(p=>[p.metricId,p.value])),{
    'supabase.disk_provisioned_gb':'12','supabase.disk_provisioned_iops':'3000','supabase.disk_throughput_bytes_per_second':'131072000',
    'supabase.disk_autoscale_growth_percent':'50','supabase.disk_autoscale_max_gb':'70','supabase.selected_addons':'0'
  })
})

test('organization membership includes projects created by others, rejects incoherent pagination',async()=>{
  const {findProvider,listSupabaseResources}=await import('../src/index.ts')
  const manifest=findProvider('supabase')!
  const routes:string[]=[]
  const fetcher=async(input:RequestInfo|URL)=>{
    const url=new URL(input.toString());routes.push(url.pathname)
    if(url.pathname==='/v1/organizations')return Response.json([{slug:'org-z',name:'Z'},{slug:'org-a',name:'A'}])
    assert.equal(url.searchParams.get('limit'),'100')
    const ref=url.pathname.includes('org-a')?projectId:'zyxwvutsrqponmlkjihg'
    return Response.json({projects:[{name:'Project',ref,inserted_at:timestamp}],pagination:{count:1,limit:100,offset:0}})
  }
  assert.deepEqual((await listSupabaseResources(manifest,{apiKey:credentials.apiKey},now,fetcher)).map(p=>p.id),
    ['project/'+projectId,'project/zyxwvutsrqponmlkjihg'])
  assert.ok(routes.includes('/v1/organizations/org-z/projects'))
  await assert.rejects(listSupabaseResources(manifest,credentials,now,async url=>String(url).endsWith('/organizations')?
    Response.json([{slug:'org-a'}]):Response.json({projects:[],pagination:{count:10,limit:100,offset:0}})),{code:'invalid_response'})
})

test('organization entitlements publish enabled, finite thresholds once and keep the issuing organization',async()=>{
  const {findProvider}=await import('../src/index.ts')
  const {listSupabaseResourcePage}=await import('../src/supabase-account.ts')
  const feature=(key:string,value:number,unit:string,unlimited=false)=>({feature:{key,type:'numeric'},type:'numeric',hasAccess:true,
    config:{enabled:true,value,unit,unlimited}})
  const entries=[feature('log.retention_days',28,'days'),feature('backup.retention_days',7,'days'),
    feature('function.max_count',0,'count'),feature('realtime.max_concurrent_users',-1,'users',true)]
  const makeFetch=(rows:unknown[])=>async (input:RequestInfo|URL)=>{
    const path=new URL(input.toString()).pathname
    if (path==='/v1/organizations') return Response.json([{slug:'team-a'}])
    if (path.endsWith('/entitlements')) return Response.json({entitlements:rows})
    return Response.json({projects:[],pagination:{count:0,offset:0,limit:100}})
  }
  const manifest=findProvider('supabase')!
  const page=await listSupabaseResourcePage(manifest,credentials,now,makeFetch(entries))
  assert.deepEqual(page.observations?.map(p=>[p.metricId,p.value,p.resourceId,p.quotaLimitKind]),[
    ['supabase.log_retention_days','28','organization/team-a','finite'],
    ['supabase.backup_retention_days','7','organization/team-a','finite'],
    ['supabase.function_count_limit','0','organization/team-a','finite']])
  assert.equal(page.observations?.find(p=>p.metricId==='supabase.function_count_limit')?.coverage,'resource')
  for (const malformed of [[...entries,entries[0]], [feature('log.retention_days',3,'months')]]) {
    const rejected=await listSupabaseResourcePage(manifest,credentials,now,makeFetch(malformed))
    assert.equal(rejected.observations?.length ?? 0,0)
    assert.ok(rejected.sources?.some(s=>s.id==='organization/team-a/supabase-entitlements' && s.error==='invalid_response'))
  }
})

test('keeps the latest bucket and sums timestamped service rows in the requested trailing hour without rounding',async()=>{
  const {collectProviderPage}=await import('../src/index.ts')
  const row=(at:string,auth:string)=>'{"timestamp":"'+at+'","total_auth_requests":'+auth+',"total_rest_requests":1,"total_storage_requests":0,"total_realtime_requests":2}'
  const collect=(result:string[])=>collectProviderPage('supabase',credentials,now,undefined,async url=>
    String(url).includes('usage.api-counts?')?new Response('{"result":['+result.join(',')+']}',{headers:{'content-type':'application/json'}}):
    new Response(null,{status:403}))
  const result=await collect([row(timestamp,'1'),row('2026-11-30T04:11:00Z','9007199254740993')])
  assert.equal(result.observations.find(p=>p.metricId==='supabase.auth_requests')?.value,'1')
  const sum=result.observations.find(p=>p.metricId==='supabase.last_hour_auth_requests')
  assert.deepEqual([sum?.value,sum?.completeness,sum?.periodStart],['9007199254740994','unknown',undefined])
  for (const result of [
    [row('2021-01-01T00:00:00Z','9')], [row(timestamp,'1'),row(timestamp,'3')],
    [row(timestamp,'"12"')], [row(timestamp,'0.5')], [row(timestamp,'1').replace(',"total_storage_requests":0','')]
  ]) await assert.rejects(collect(result),(error:unknown)=>typeof error==='object' && error!==null &&
    'sources' in error && Array.isArray(error.sources) && error.sources.some(s=>s.id==='supabase-service-requests' && s.error==='invalid_response'))
})

test('validates the overlapping boundary and stable count, reads entitlements only once per organization',async()=>{
  const {findProvider,listSupabaseResourcePage}=await import('../src/index.ts')
  const manifest=findProvider('supabase')!
  const refs=Array.from({length:103},(_,i)=>'abcdefghijklmnopqr'+String.fromCharCode(97+Math.floor(i/26),97+i%26))
  let grants=0
  let changed=false
  const fetcher=async (input:RequestInfo|URL)=>{
    const url=new URL(input.toString())
    if (url.pathname==='/v1/organizations') return Response.json([{slug:'one'}])
    if (url.pathname.endsWith('/entitlements')) {grants++;return Response.json({entitlements:[]})}
    const offset=Number(url.searchParams.get('offset'))
    const projects=refs.slice(offset,offset+100).map(ref=>({ref,name:'Project'}))
    if (changed) projects[0]!.ref=refs[2]!
    return Response.json({projects,pagination:{count:103,limit:100,offset}})
  }
  const first=await listSupabaseResourcePage(manifest,credentials,now,fetcher)
  const second=await listSupabaseResourcePage(manifest,credentials,now,fetcher,first.nextCursor)
  assert.equal(first.resources.filter(r=>r.id.startsWith('project/')).length,100)
  assert.equal(first.resources.filter(r=>r.id==='organization/one').length,1)
  assert.deepEqual(second.resources.map(r=>r.id),refs.slice(100).map(ref=>'project/'+ref))
  assert.equal(second.nextCursor,undefined)
  assert.equal(grants,1)
  changed=true
  await assert.rejects(listSupabaseResourcePage(manifest,credentials,now,fetcher,first.nextCursor),{code:'invalid_response'})
})

test('isolates missing organization grants and a denied analytics source from independent rate limits',async()=>{
  const {findProvider,listSupabaseResourcePage,collectSupabaseResourcePage}=await import('../src/index.ts')
  const manifest=findProvider('supabase')!
  const fallback=await listSupabaseResourcePage(manifest,credentials,now,async input=>{
    const url=new URL(input.toString())
    if(url.pathname==='/v1/organizations')return Response.json([{slug:'org-one'},{slug:'org-two'}])
    if(url.pathname==='/v1/projects')return Response.json([{ref:projectId,name:'Local',organization_slug:'org-one'},
      {ref:'zyxwvutsrqponmlkjihg',name:'Other',organization_slug:'org-two'}])
    return new Response(null,{status:403})
  })
  assert.deepEqual(fallback.resources,[{id:'project/'+projectId,name:'Local'},{id:'organization/org-one',name:'org-one'}])
  assert.equal(fallback.error,'unauthorized')
  assert.ok(fallback.nextCursor)
  const calls:string[]=[]
  await assert.rejects(listSupabaseResourcePage(manifest,credentials,now,async url=>{
    calls.push(String(url));return new Response(null,{status:401})
  }),{code:'unauthorized'})
  assert.equal(calls.length,1)
  const before=Date.now()
  const page=await collectSupabaseResourcePage(manifest,credentials,['project/'+projectId,'project/zyxwvutsrqponmlkjihg'],now,{fetcher:async url=>
    String(url).includes('zyxw') && String(url).includes('usage.api-counts')?
      new Response(null,{status:429,headers:{'X-RateLimit-Reset':'30'}}):new Response(null,{status:403})})
  assert.equal(page.error,'rate_limited')
  assert.ok((page.retryAt ?? 0)>=before+30000)
  assert.ok(page.sources?.some(s=>s.id==='project/zyxwvutsrqponmlkjihg/supabase-service-requests' && s.error==='rate_limited'))
})

test('binds Supabase bearer reads to the documented calls and rejects arbitrary or altered requests before fetch',async()=>{
  const {createProviderHttp}=await import('../../plugin-sdk/src/index.ts')
  const {findProvider}=await import('../src/index.ts')
  const manifest=findProvider('supabase')!
  const fetcher:typeof fetch=async()=>assert.fail('unexpected fetch')
  for (const endpoint of [
    {auth:'bearer',path:'/v1/projects/'+projectId+'/secrets'},
    {auth:'bearer',path:'/v1/organizations/org/projects?limit=100&offset=0&sort=created_asc&statuses=INACTIVE'},
    {auth:'bearer',path:'/v1/organizations',origin:'https://example.org'},
    {auth:'bearer',path:'/v1/organizations',emptyPost:true}
  ] as const) assert.throws(()=>createProviderHttp(manifest,endpoint,{apiKey:credentials.apiKey},fetcher),{code:'invalid_manifest'})
  await assert.rejects(createProviderHttp(manifest,{auth:'bearer',path:'/v1/organizations'},
    {apiKey:credentials.apiKey},fetcher).get('https://example.org'),{code:'unsupported_cursor'})
})

test('tracks the account-issued tier and clears old positive indicators while preserving unknown plans',async()=>{
  const {findProvider,listSupabaseResourcePage}=await import('../src/index.ts')
  const organization={id:'native-id',slug:'studio'}
  const read=(profile:Record<string,unknown>)=>listSupabaseResourcePage(findProvider('supabase')!,credentials,now,async input=>{
    const url=new URL(input.toString())
    if(url.pathname==='/v1/organizations') return Response.json([organization])
    if(url.pathname.endsWith('/projects')) return Response.json({projects:[],pagination:{limit:100,offset:0,count:0}})
    if(url.pathname.endsWith('/entitlements')) return Response.json({entitlements:[]})
    return Response.json(profile)
  })
  for (const plan of ['pro','free']) {
    const page=await read({id:'native-id',plan})
    const active=page.observations?.filter(p=>p.metricId==='supabase.organization_plan_active') ?? []
    assert.equal(active.length,5)
    assert.deepEqual(active.filter(p=>p.value==='1').map(p=>p.resourceId),['organization/studio/plan/'+plan])
    assert.equal(active.filter(p=>p.value==='0').length,4)
    assert.equal(page.error,undefined)
  }
  const empty=await read({id:'native-id'})
  assert.equal(empty.observations?.length,0)
  assert.ok(empty.sources?.some(s=>s.id==='organization/studio/supabase-plan' && s.status==='no_data'))
  for(const profile of [{id:'elsewhere',plan:'pro'},{id:'native-id',plan:'other'}]) {
    const rejected=await read(profile)
    assert.equal(rejected.observations?.length,0)
    assert.ok(rejected.sources?.some(s=>s.id==='organization/studio/supabase-plan' && s.error==='invalid_response'))
    assert.equal(rejected.error,undefined)
  }
})

test('refreshes the exact successful org and project metrics and preserves siblings on denied reads', async()=>{
  const {findProvider,listSupabaseResourcePage,collectSupabaseResourcePage}=await import('../src/index.ts')
  const manifest=findProvider('supabase')!
  const collect=async(denyProfile:boolean)=>listSupabaseResourcePage(manifest,credentials,now,async input=>{
    const path=new URL(input.toString()).pathname
    if(path==='/v1/organizations')return Response.json([{slug:'one',id:'one-id',name:'One'}])
    if(path.endsWith('/projects'))return Response.json({projects:[],pagination:{count:0,offset:0,limit:100}})
    if(path.endsWith('/entitlements'))return Response.json({entitlements:[]})
    return denyProfile?new Response(null,{status:403}):Response.json({id:'one-id'})
  })
  const empty=await collect(false)
  assert.deepEqual(empty.resources,[{id:'organization/one',name:'One'}])
  assert.deepEqual(empty.refreshResourceMetrics?.find(r=>r.descendants),{
    resourceId:'organization/one/plan',metricIds:['supabase.organization_plan_active'],descendants:true})
  const partial=await collect(true)
  assert.deepEqual(partial.refreshResourceMetrics?.map(r=>r.resourceId),['organization/one'])
  assert.equal(partial.error,undefined)
  const resourceId='project/'+projectId
  const page=await collectSupabaseResourcePage(manifest,credentials,[resourceId],now,{fetcher:async input=>{
    const path=new URL(input.toString()).pathname
    return path.endsWith('/disk/autoscale')?Response.json({growth_percent:null,min_increment_gb:null,max_size_gb:null}):
      path.includes('/analytics/')?Response.json({result:[]}):new Response(null,{status:403})
  }})
  const refreshed=page.refreshResourceMetrics?.flatMap(r=>r.metricIds) ?? []
  assert.ok(refreshed.includes('supabase.disk_autoscale_max_gb'))
  assert.ok(refreshed.includes('supabase.last_hour_rest_requests'))
  assert.ok(!refreshed.includes('supabase.disk_provisioned_gb'))
  assert.ok(page.refreshResourceMetrics?.every(r=>r.resourceId===resourceId && !r.descendants))
})

test('direct account collection stays within its request budget during partial project discovery',async()=>{
  const {collectProviderPage,findProvider}=await import('../src/index.ts')
  const refs=[projectId,'bbbbbbbbbbbbbbbbbbbb','cccccccccccccccccccc']
  let calls=0
  const fetcher=async(input:RequestInfo|URL)=>{
    ++calls
    const path=new URL(input.toString()).pathname
    if(path==='/v1/organizations') return Response.json([{slug:'alpha',id:'native',name:'Alpha'}])
    if(path==='/v1/organizations/alpha/projects') return new Response(null,{status:403})
    if(path==='/v1/organizations/alpha') return Response.json({id:'native',plan:'team'})
    if(path.endsWith('/entitlements')) return Response.json({entitlements:[]})
    if(path==='/v1/projects') return Response.json(refs.map(ref=>({ref,name:'Project',organization_slug:'alpha'})))
    if(path.includes('/analytics/')) return Response.json({result:[]})
    return new Response(null,{status:403})
  }
  let cursor:string|undefined
  const seen:string[]=[]
  let totalPlans=0
  do {
    calls=0
    const page=await collectProviderPage('supabase',{apiKey:credentials.apiKey},now,cursor,fetcher)
    assert.ok(calls<=findProvider('supabase')!.jobs[0]!.maxRequests)
    seen.push(...(page.resources ?? []).map(r=>r.id))
    totalPlans+=page.observations.filter(p=>p.metricId==='supabase.organization_plan_active').length
    cursor=page.nextCursor
  } while(cursor)
  assert.equal(totalPlans,5)
  assert.deepEqual(seen,refs.map(ref=>'project/'+ref))
})

test('rejects inventory continuation if organization memberships changed between the first and final page',async()=>{
  const {listSupabaseResourcePage,findProvider}=await import('../src/index.ts')
  let changed=false
  const fetcher=async(input:RequestInfo|URL)=>{
    const path=new URL(input.toString()).pathname
    if(path==='/v1/organizations') return Response.json((changed?['alpha','one','two']:['one','two']).map(slug=>({id:slug,slug})))
    if(path.endsWith('/projects')) return Response.json({projects:[],pagination:{count:0,limit:100,offset:0}})
    return new Response(null,{status:403})
  }
  const manifest=findProvider('supabase')!
  const page=await listSupabaseResourcePage(manifest,credentials,now,fetcher)
  changed=true
  await assert.rejects(listSupabaseResourcePage(manifest,credentials,now,fetcher,page.nextCursor),{code:'invalid_response'})
})

test('contradictory success envelopes and row markers preserve previous scopes',async()=>{
  const {findProvider,listSupabaseResourcePage,collectSupabaseResourcePage}=await import('../src/index.ts')
  const manifest=findProvider('supabase')!
  const inventory=(changes:Record<string,unknown>)=>listSupabaseResourcePage(manifest,credentials,now,async input=>{
    const path=new URL(input.toString()).pathname
    if(path==='/v1/organizations')return Response.json([{slug:'org',id:'native'}])
    if(path.endsWith('/projects'))return Response.json(changes.projects ?? {projects:[],pagination:{count:0,offset:0,limit:100}})
    if(path.endsWith('/entitlements'))return Response.json(changes.entitlements ?? {entitlements:[]})
    return Response.json(changes.profile ?? {id:'native',plan:'team'})
  })
  for(const payload of [
    {projects:[],pagination:{count:0,offset:0,limit:100},error:'partial inventory'},
    {projects:[],pagination:{count:0,offset:0,limit:100,next_cursor:'another'}},
    {projects:[{ref:projectId,name:'Only sample',partial:true}],pagination:{count:1,offset:0,limit:100}}
  ]) await assert.rejects(inventory({projects:payload}),{code:'invalid_response'})
  const independent=await inventory({entitlements:{entitlements:[],has_more:true},profile:{id:'native',plan:'team',truncated:true}})
  assert.equal(independent.error,undefined)
  assert.ok(independent.sources?.some(s=>s.id.endsWith('/supabase-projects') && s.status==='no_data'))
  assert.deepEqual(independent.refreshResourceMetrics,[])
  assert.equal(independent.sources?.filter(s=>s.error==='invalid_response').length,2)
  const row=await collectSupabaseResourcePage(manifest,credentials,['project/'+projectId],now,{fetcher:async input=>{
    const p=new URL(input.toString()).pathname
    if(p.includes('usage.api-requests-count'))return Response.json({result:[],has_more:true})
    if(p.endsWith('/disk/util'))return Response.json({timestamp,metrics:{fs_used_bytes:0,fs_avail_bytes:1,fs_size_bytes:1}})
    if(p.endsWith('/disk/autoscale'))return Response.json({growth_percent:null,min_increment_gb:null,max_size_gb:null,meta:{nextPageToken:'next'}})
    return new Response(null,{status:403})
  }})
  assert.ok(row.sources?.some(s=>s.id.endsWith('/supabase-api-requests') && s.error==='invalid_response'))
  assert.ok(row.sources?.some(s=>s.id.endsWith('/supabase-disk-autoscale') && s.error==='invalid_response'))
  assert.deepEqual(row.refreshResourceMetrics?.flatMap(r=>r.metricIds).sort(),['supabase.filesystem_available_bytes','supabase.filesystem_total_bytes','supabase.filesystem_used_bytes'])
})

test('optional organization throttling carries a relative reset independently of authoritative inventory',async()=>{
  const {findProvider,listSupabaseResourcePage}=await import('../src/index.ts')
  const before=Date.now()
  const page=await listSupabaseResourcePage(findProvider('supabase')!,credentials,now,async input=>{
    const path=new URL(input.toString()).pathname
    if(path==='/v1/organizations')return Response.json([{slug:'org',id:'native'}])
    if(path.endsWith('/projects'))return Response.json({projects:[],pagination:{count:0,limit:100,offset:0}})
    if(path.endsWith('/entitlements'))return new Response(null,{status:429,headers:{'x-ratelimit-reset':'17'}})
    return Response.json({id:'native',plan:'free'})
  })
  assert.equal(page.error,undefined)
  assert.ok((page.retryAt ?? 0)>=before+17000)
  assert.deepEqual(page.refreshResourceMetrics?.map(r=>r.resourceId),['organization/org/plan'])
  assert.ok(page.sources?.some(r=>r.id.endsWith('supabase-entitlements') && r.error==='rate_limited'))
})
