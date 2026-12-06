import assert from 'node:assert/strict'
import {test} from 'node:test'
import {ProviderError} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/index.ts'
import {neonComputeWindow,readNeonComputeEvidence} from '../src/neon-compute-evidence.ts'

const manifest = findProvider('neon')!
const credentials = {organizationId:'org-example',apiKey:'fixture-key'}
const now = new Date('2026-12-06T08:00:00Z')
const window = {start:'2026-12-01',end:'2026-12-03'}
const org = {id:'org-example',plan:'launch',managed_by:'console'}
const start = '2026-11-25T09:01:02.123456Z'
const uuid = 'a9057a84-1950-4365-a0e7-830f5180b7bd'
const buckets = [
  {timeframe_start:'2026-12-01T00:00:00Z',timeframe_end:'2026-12-02T00:00:00Z',metrics:[{metric_name:'compute_unit_seconds',value:0}]},
  {timeframe_start:'2026-12-02T00:00:00Z',timeframe_end:'2026-12-03T00:00:00Z',metrics:[{metric_name:'compute_unit_seconds',value:7200}]}
]
const period = {period_id:uuid,period_plan:'launch',period_start:start,consumption:buckets}
const project = (id:string,override:Record<string,unknown> = {}) => ({project_id:id,periods:[{...period,...override}]})
async function read(pages:unknown[], organization:unknown = org, urls:URL[] = []) {
  return readNeonComputeEvidence(manifest,credentials,window,now,async (input,init) => {
    const url = new URL(String(input))
    urls.push(url)
    assert.equal(url.origin,'https://console.neon.tech')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-key')
    if (urls.length === 1) {
      assert.equal(url.pathname,'/api/v2/organizations/org-example')
      return Response.json(organization)
    }
    assert.equal(url.pathname,'/api/v2/consumption_history/v2/projects')
    assert.deepEqual([...url.searchParams.keys()].filter(key=>key !== 'cursor').sort(),['from','granularity','limit','metrics','org_id','to'])
    assert.equal(url.searchParams.get('org_id'),'org-example')
    assert.equal(url.searchParams.get('from'),'2026-12-01T00:00:00.000Z')
    assert.equal(url.searchParams.get('to'),'2026-12-03T00:00:00.000Z')
    assert.equal(url.searchParams.get('granularity'),'daily')
    assert.equal(url.searchParams.get('metrics'),'compute_unit_seconds')
    const page = pages.shift()
    assert.notEqual(page,undefined,'unexpected page')
    return page instanceof Response ? page : Response.json(page)
  })
}

test('only closed UTC days within both the 31-day window and the rolling daily retention are eligible', () => {
  assert.deepEqual(neonComputeWindow('2026-11-05','2026-12-06',now),{start:'2026-11-05',end:'2026-12-06'})
  for (const [from,to] of [['2026-11-04','2026-12-06'],['2026-12-01','2026-12-07'],['2026-12-01','2026-12-01'],
    ['2026-11-31','2026-12-05'],['2026-10-07','2026-10-08'],['2026-12-1','2026-12-05'],[null,'2026-12-06']]) {
    assert.equal(neonComputeWindow(from,to,now),null)
  }
  const midnight = new Date('2026-12-06T00:00:00Z')
  assert.deepEqual(neonComputeWindow('2026-10-07','2026-10-08',midnight),{start:'2026-10-07',end:'2026-10-08'})
})

test('opaque project pagination retains exact local period and explicit zero, without requiring shared UUIDs', async () => {
  const urls:URL[] = []
  const cursor = 'phase+1/=a&project_ids=oops#test'
  const second = project('y',{period_id:'16239b27-f797-4d20-9565-487c918bfc41'})
  const larger = JSON.stringify({projects:[second]}).replace('"value":7200','"value":9007199254740993')
  assert.deepEqual(await read([{projects:[project('x')],pagination:{cursor},degraded_sources:['ai_gateway']},
    new Response(larger,{headers:{'content-type':'application/json'}})],org,urls),{
    state:'ready',plan:'launch',periodStart:start,periodEnd:null,projects:[
      {id:'x',daily:[{date:'2026-12-01',cuSeconds:'0'},{date:'2026-12-02',cuSeconds:'7200'}]},
      {id:'y',daily:[{date:'2026-12-01',cuSeconds:'0'},{date:'2026-12-02',cuSeconds:'9007199254740993'}]}
    ]
  })
  assert.equal(urls.length,3)
  assert.equal(urls[2]!.searchParams.get('cursor'),cursor)
})

test('historical terms can differ from the current organization plan while open terms need corroboration', async () => {
  const closed = project('past',{period_plan:'scale',period_end:'2026-12-04T02:03:04Z'})
  assert.equal((await read([{projects:[closed]}])).state,'ready')
  assert.deepEqual(await read([{projects:[project('open',{period_plan:'scale'})]}]),{state:'mixed_period'})
  for (const plan of ['free','business','enterprise','scale_v1','agent','UNKNOWN']) {
    assert.deepEqual(await read([{projects:[project('past',{period_plan:plan,period_end:'2026-12-04T00:00:00Z'})]}]),{state:'unsupported_plan'})
  }
  for (const managed_by of ['marketplace','unknown']) {
    assert.deepEqual(await read([],{...org,managed_by}),{state:'unsupported_plan'})
  }
  await assert.rejects(()=>read([],{...org,id:'other'}),{code:'invalid_response'})
})

test('an empty organization is distinct from a project with incomplete daily or period evidence',async()=>{
  assert.deepEqual(await read([{projects:[]}]),{state:'no_data'})
  for (const p of [
    {project_id:'one',periods:[]},project('one',{consumption:[]}),project('one',{consumption:buckets.slice(1)}),
    project('one',{consumption:[buckets[0],{...buckets[1],metrics:[]}]}),
    project('one',{consumption:[buckets[0],{...buckets[1],timeframe_start:'2026-12-02T00:00:00.000000001Z'}]}),
    project('one',{consumption:[buckets[0],buckets[0]]}),
    project('one',{period_id:undefined}),project('one',{period_start:undefined})
  ]) assert.deepEqual(await read([{projects:[p]}]),{state:'incomplete'})
})

test('mismatched project terms, split terms and partial term coverage cannot quote',async()=>{
  for (const other of [
    project('two',{period_start:'2026-11-25T09:01:02.123456001Z'}),
    project('two',{period_end:'2026-12-05T00:00:00Z'}),
    project('two',{period_start:'2026-12-01T00:00:00.000000001Z'}),
    project('two',{period_end:'2026-12-02T23:59:59.999999999Z'}),
    {project_id:'two',periods:[period,{...period,period_id:'16239b27-f797-4d20-9565-487c918bfc41'}]}
  ]) assert.deepEqual(await read([{projects:[project('one'),other]}]),{state:'mixed_period'})
})

test('malformed identities, counts and cursors never publish a partial organization',async()=>{
  for (const pages of [
    [{projects:[project('one',{period_id:'imposter'})]}],
    [{projects:[project('one')],pagination:{cursor:'next'}},{projects:[project('one')]}],
    [{projects:[project('one')],pagination:{cursor:'next'}},{projects:[project('two')],pagination:{cursor:'next'}}],
    [{projects:[project('one')],pagination:{cursor:12}}],
    [{projects:[project('one',{consumption:[buckets[0],{...buckets[1],metrics:[{metric_name:'compute_unit_seconds',value:-1}]}]})]}]
  ]) await assert.rejects(()=>read(pages),{code:'invalid_response'})
})

test('a saturated final page, a remaining sixth continuation and upstream errors withhold evidence',async()=>{
  const urls:URL[] = []
  const continued = Array.from({length:5},(_,i)=>({projects:[project('p'+i)],pagination:{cursor:'cursor-'+i}}))
  assert.deepEqual(await read(continued,org,urls),{state:'incomplete'})
  assert.equal(urls.length,6)
  const limit = Number(urls[1]!.searchParams.get('limit'))
  assert.ok(limit >= 1 && limit <= 100)
  assert.deepEqual(await read([{projects:Array.from({length:limit},(_,i)=>project('p'+i))}]),{state:'incomplete'})
  await assert.rejects(()=>read([{projects:[project('one')],pagination:{cursor:'next'}},
    new Response(null,{status:429,headers:{'retry-after':'120'}})]),
    (error:unknown)=>error instanceof ProviderError && error.code === 'rate_limited' && error.retryAt! > 0)
})

test('the evidence request rejects partial HTTP and ambiguous JSON bodies and preserves a 503 retry deadline',async()=>{
  const body = JSON.stringify({projects:[project('one')]})
  for (const response of [
    new Response(body,{status:206,headers:{'content-type':'application/json'}}),
    new Response(body,{headers:{'content-type':'application/json','content-range':'items 0-0/2'}}),
    new Response(body,{headers:{'content-type':'application/json',link:'<https://example.invalid/next>; rel="next"'}}),
    new Response(body.replace('"project_id":"one"','"project_id":"other","project_id":"one"'),{headers:{'content-type':'application/json'}})
  ]) await assert.rejects(()=>read([response]),{code:'invalid_response'})
  await assert.rejects(()=>read([new Response(null,{status:503,headers:{'retry-after':'120'}})]),
    (error:unknown)=>error instanceof ProviderError && error.code==='upstream_error' && error.httpStatus===503 && error.retryAt! > 0)
})

test('a partial-project indication or conflicting organization ID cannot establish an organization total',async()=>{
  assert.deepEqual(await read([{projects:[project('one')],unavailable_project_ids:['two']}]),{state:'incomplete'})
  await assert.rejects(()=>read([{org_id:'org-other',projects:[project('one')]}]),{code:'invalid_response'})
  await assert.rejects(()=>read([{projects:[{...project('one'),org_id:'org-other'}]}]),{code:'invalid_response'})
})

test('a future period_end cannot bypass corroboration as a historical term',async()=>{
  const future = project('p',{period_plan:'scale',period_end:'2026-12-06T08:00:00.000000001Z'})
  assert.deepEqual(await read([{projects:[future]}]),{state:'incomplete'})
})
