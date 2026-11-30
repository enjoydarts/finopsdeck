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
  assert.equal(requests, 3)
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
  assert.deepEqual(manifest.connections[0]?.scopes,['projects_read','infra_disk_config_read','analytics_usage_read'])
  const other = 'zyxwvutsrqponmlkjihg'
  const projects = await listSupabaseResources(manifest,credentials,now,async (url,init) => {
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
    return Response.json({result:[]})
  }})
  assert.equal(page.error,'unauthorized')
  assert.deepEqual(page.sources,[{id:'project/' + projectId,status:'available'},{id:'project/' + other,status:'unavailable',error:'unauthorized'}])
  assert.ok(page.observations.every(point => point.resourceId === 'project/' + projectId))
  assert.equal(page.observations[0]?.value,'0')
  await assert.rejects(listSupabaseResources(manifest,credentials,now,async () => new Response(null,{status:403})),{code:'unauthorized'})
  await assert.rejects(listSupabaseResources(manifest,credentials,now,async () => Response.json([{ref:'../another',name:'Bad'}])),{code:'invalid_response'})
})
