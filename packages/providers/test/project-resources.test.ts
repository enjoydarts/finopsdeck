import test from 'node:test'
import assert from 'node:assert/strict'
import {collectHetznerResourcePage,collectSentryResourcePage,findProvider,listHetznerResources,listSentryResources} from '../src/index.ts'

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

test('Hetzner pages durable server IDs and advances to the next family without certifying a failed list',async()=>{
  assert.deepEqual(hetzner.fields.map(f=>f.id),['apiKey'])
  const projects=Array.from({length:8},(_,i)=>({id:i+71,name:'Server '+i}))
  const meta={pagination:{page:1,per_page:8,previous_page:null,next_page:2,last_page:2,total_entries:9}}
  const p=await listHetznerResources(hetzner,token,at,async input=>new URL(String(input)).pathname==='/v1/pricing'?
    new Response(null,{status:403}):Response.json({servers:projects,meta}))
  assert.equal(p.nextCursor,'server:2:78:9:8');assert.deepEqual(p.resources.map(r=>r.id),projects.map(r=>'server/'+r.id))
  assert.deepEqual(p.completedResourcePrefixes,[])
  const final=await listHetznerResources(hetzner,token,at,async()=>Response.json({servers:[],meta}),p.nextCursor)
  assert.equal(final.error,'invalid_response');assert.deepEqual(final.completedResourcePrefixes,[])
  assert.equal(final.nextCursor,'load-balancer:1:0:x:0')
  await assert.rejects(collectHetznerResourcePage(hetzner,token,['server/01'],at),{code:'invalid_response'})
})
