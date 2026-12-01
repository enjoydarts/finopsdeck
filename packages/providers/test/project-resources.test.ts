import test from 'node:test'
import assert from 'node:assert/strict'
import {collectHetznerResourcePage,collectSentryResourcePage,findProvider,listHetznerResources,listSentryResources,syncProviderPage} from '../src/index.ts'

const at = '2026-11-30T12:00:00Z'
const sentry = findProvider('sentry')!
const hetzner = findProvider('hetzner')!
const token = {apiKey:'example'}
const org = {...token,organization:'my-org'}
const path = 'https://sentry.io/api/0/organizations/my-org/projects/'
const next = (url: string) => '<' + url + '>; rel="next"; results="true"'
const projects = [{id:'21',name:'Primary',teams:['ignored']},{id:'48',name:'Secondary'}]

test('organization project discovery follows the documented opaque Sentry Link cursor and emits safe metadata', async () => {
  assert.deepEqual(sentry.fields.map(field => field.id),['organization','apiKey','apiRegion'])
  const list = await listSentryResources(sentry,{...org,projectId:'17'},at,async (input,init) => {
    assert.equal(String(input),path + '?per_page=2')
    assert.equal(init?.redirect,'manual')
    return Response.json(projects,{headers:{link:next(path + '?cursor=218%3A0%3A0')}})
  })
  assert.deepEqual(list,{resources:[{id:'project/21',name:'Primary'},{id:'project/48',name:'Secondary'}],nextCursor:'218:0:0',
    sources:[{id:'sentry-inventory',status:'available'}]})
  const end = await listSentryResources(sentry,org,at,async input => {
    assert.equal(new URL(String(input)).searchParams.get('cursor'),'218:0:0')
    return Response.json([{id:'55',name:'Last'}],{headers:{link:'<' + path + '?cursor=100:1:0>; rel="next"; results="false"'}})
  },list.nextCursor)
  assert.deepEqual(end,{resources:[{id:'project/55',name:'Last'}],sources:[{id:'sentry-inventory',status:'available'}]})
  for (const target of ['https://untrusted.test/?cursor=3:0:0',path.replace('my-org','other') + '?cursor=3:0:0',path + '?cursor=2&cursor=4']) {
    await assert.rejects(listSentryResources(sentry,org,at,async () => Response.json(projects,{headers:{link:next(target)}})),{code:'invalid_response'})
  }
  await assert.rejects(listSentryResources(sentry,org,at,async () => Response.json(projects)),{code:'invalid_response'})
})

test('Sentry history retains project scopes, empty results, partial errors and requested UTC day', async () => {
  const fetcher: typeof fetch = async input => {
    const q = new URL(String(input)).searchParams
    if (q.get('project') === '48') return new Response(null,{status:403})
    assert.equal(q.get('project'),'21')
    assert.equal(q.get('start'),'2026-11-25T00:00:00.000Z')
    const groups = q.get('category') === 'attachment' && q.get('field') === 'sum(quantity)' ?
      [{by:{category:'attachment',outcome:'accepted'},totals:{'sum(quantity)':0},series:{'sum(quantity)':[0]}}] : []
    return Response.json({start:q.get('start'),end:q.get('end'),intervals:[q.get('start')],groups})
  }
  const day = await collectSentryResourcePage(sentry,org,['project/21','project/48'],at,{date:'2026-11-25',fetcher})
  assert.deepEqual(day.observations.map(row => [row.resourceId,row.value,row.observedAt]),[['project/21','0','2026-11-30T12:00:00.000Z']])
  assert.equal(day.error,'unauthorized')
  assert.equal(day.sources?.length,10)
  assert.deepEqual(day.sources?.find(s=>s.status==='available'),{id:'project/21/sentry-attachment-bytes',status:'available'})
  assert.ok(day.sources?.filter(s=>s.id.startsWith('project/48/')).every(s=>s.error==='unauthorized'))
  await assert.rejects(collectSentryResourcePage(sentry,org,['project/-1'],at,{fetcher:async () => assert.fail()}))
})

test('Hetzner lists servers in the token project with numbered pagination and verifies each server response', async () => {
  assert.deepEqual(hetzner.fields.map(field => field.id),['apiKey'])
  const page = await listHetznerResources(hetzner,{...token,serverId:'17'},at,async input => {
    assert.equal(new URL(String(input)).searchParams.get('page'),'1')
    return Response.json({servers:[{id:77,name:'one'}],meta:{pagination:{page:1,next_page:2}}})
  })
  assert.deepEqual(page,{resources:[{id:'server/77',name:'one'}],nextCursor:'2'})
  await assert.rejects(listHetznerResources(hetzner,token,at,async () => Response.json({
    servers:[],meta:{pagination:{page:2,next_page:2}}
  }),'2'),{code:'invalid_response'})
  const scoped = await collectHetznerResourcePage(hetzner,token,['server/77','server/88'],at,{fetcher:async input => {
    assert.match(String(input),/\/v1\/servers\/(?:77|88)$/)
    return Response.json({server:{id:77,included_traffic:10,outgoing_traffic:0}})
  }})
  assert.equal(scoped.error,'invalid_response')
  assert.deepEqual(scoped.observations.map(row => [row.resourceId,row.value]),[['server/77','0'],['server/77','10']])
  const empty = await syncProviderPage('hetzner',token,{kind:'snapshot',observedAt:at},async () =>
    Response.json({servers:[],meta:{pagination:{page:1,next_page:null}}}))
  assert.deepEqual(empty.resources,[])
  assert.deepEqual(empty.observations,[])
})
