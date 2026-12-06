import assert from 'node:assert/strict'
import {test} from 'node:test'
import {ProviderError} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/index.ts'
import {neonComputeWindow,readNeonComputeEvidence,readNeonPaidEstimateEvidence} from '../src/neon-compute-evidence.ts'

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
const orgKey = {auth_method:'api_key_org',account_id:org.id}
const inventory = {projects:['a','b'].map(id=>({id,name:id,org_id:org.id,owner_id:org.id,created_at:'2026-12-04T00:00:00Z'}))}
const proofResponse = (value:unknown) => value instanceof Response ? value : Response.json(value)
const paidMetrics = 'compute_unit_seconds,root_branch_bytes_month,child_branch_bytes_month,instant_restore_bytes_month,snapshot_storage_bytes_month,object_storage_bytes_month,public_network_transfer_bytes,private_network_transfer_bytes'
async function read(pages:unknown[], organization:unknown = org, urls:URL[] = [], auth:unknown = orgKey, proof:unknown = inventory, paid = false) {
  const reader = paid ? readNeonPaidEstimateEvidence : readNeonComputeEvidence
  return reader(manifest,credentials,window,now,async (input,init) => {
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
    if (url.pathname === '/api/v2/auth') {
      assert.equal(url.search,'')
      return proofResponse(auth)
    }
    if (url.pathname === '/api/v2/projects') {
      assert.equal(url.search,'?org_id=org-example&limit=2')
      return proofResponse(proof)
    }
    if (url.pathname === '/api/v2/organizations/org-example/members') {
      assert.equal(url.search,'')
      return proofResponse(proof)
    }
    assert.equal(url.pathname,'/api/v2/consumption_history/v2/projects')
    assert.deepEqual([...url.searchParams.keys()].filter(key=>key !== 'cursor').sort(),['from','granularity','limit','metrics','org_id','to'])
    assert.equal(url.searchParams.get('org_id'),'org-example')
    assert.equal(url.searchParams.get('from'),'2026-12-01T00:00:00.000Z')
    assert.equal(url.searchParams.get('to'),'2026-12-03T00:00:00.000Z')
    assert.equal(url.searchParams.get('granularity'),'daily')
    assert.equal(url.searchParams.get('metrics'),paid ? paidMetrics : 'compute_unit_seconds')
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
  assert.deepEqual(urls.map(url=>url.pathname),['/api/v2/organizations/org-example','/api/v2/auth','/api/v2/projects',
    '/api/v2/consumption_history/v2/projects','/api/v2/consumption_history/v2/projects'])
  assert.equal(urls[4]!.searchParams.get('cursor'),cursor)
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

test('a currently Free plan cannot use the paid Consumption API or require broader credentials',async()=>{
  const urls:URL[] = []
  assert.deepEqual(await read([],{...org,plan:'free'},urls),{state:'unsupported_plan'})
  assert.deepEqual(urls.map(url=>url.pathname),['/api/v2/organizations/org-example'])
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
  assert.equal(urls.length,8)
  const limit = Number(urls[3]!.searchParams.get('limit'))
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

test('a project-scoped organization key cannot turn its one visible project into an organization estimate',async () => {
  const urls:URL[] = []
  assert.deepEqual(await read([{projects:[project('a')]}],org,urls,orgKey,{projects:[inventory.projects[0]],pagination:{cursor:'next'}}),
    {state:'scope_required'})
  assert.deepEqual(urls.map(url=>url.pathname),['/api/v2/organizations/org-example','/api/v2/auth','/api/v2/projects'])
})

test('two distinct projects must explicitly belong to the authenticated organization before reading consumption',async () => {
  for (const projects of [[],[inventory.projects[0],inventory.projects[0]],
    [inventory.projects[0],{id:'b',name:'B'}],[inventory.projects[0],{...inventory.projects[1],org_id:'org-other'}],
    [inventory.projects[0],{...inventory.projects[1],owner_id:'org-other'}],
    [inventory.projects[0],{...inventory.projects[1],created_at:undefined}]]) {
    assert.deepEqual(await read([],org,[],orgKey,{projects}),{state:'scope_required'})
  }
  for (const auth of [{...orgKey,account_id:'org-other'},{auth_method:'oauth',account_id:org.id},{}]) {
    const urls:URL[] = []
    assert.deepEqual(await read([],org,urls,auth),{state:'scope_required'})
    assert.deepEqual(urls.map(url=>url.pathname),['/api/v2/organizations/org-example','/api/v2/auth'])
  }
})

test('a terminal consumption report must account for inventory witnesses created before the exclusive end',async () => {
  const [a,b] = inventory.projects;
  const alreadyExisted = {...a,created_at:'2026-12-01T00:00:00.000Z'};
  const proof = {projects:[alreadyExisted,b]};
  assert.deepEqual(await read([{projects:[project('b')]}],org,[],orgKey,proof),{state:'incomplete'});
  assert.deepEqual(await read([{projects:[]}],org,[],orgKey,proof),{state:'incomplete'});
  assert.equal((await read([{projects:[project('a')]}],org,[],orgKey,proof)).state,'ready');
  const ownerOnly = {projects:[{...alreadyExisted,org_id:undefined},{...b,org_id:undefined}]};
  assert.equal((await read([{projects:[project('a')]}],org,[],orgKey,ownerOnly)).state,'ready');
  const justCreated = {projects:[alreadyExisted,{...b,created_at:'2026-12-02T23:59:59.999999999Z'}]};
  assert.equal((await read([{projects:[project('a')]}],org,[],orgKey,justCreated)).state,'incomplete');
  assert.equal((await read([{projects:[project('a'),project('b')]}],org,[],orgKey,justCreated)).state,'ready');
  const createdAtEnd = {projects:[alreadyExisted,{...b,created_at:'2026-12-03T00:00:00Z'}]};
  assert.equal((await read([{projects:[project('a')]}],org,[],orgKey,createdAtEnd)).state,'ready');
});

test('only the personal key of an active organization admin can quote a one-project organization',async () => {
  const auth = {auth_method:'api_key_user',account_id:'9b43cc81-24a0-433c-9e1c-f6bfe4c28433'}
  const member = {id:uuid,user_id:auth.account_id,org_id:org.id,role:'admin'}
  const user = {email:'user@example.invalid'}
  const urls:URL[] = []
  const estimate = await read([{projects:[project('a')]}],org,urls,auth,{members:[{member,user}]})
  assert.equal(estimate.state,'ready')
  assert.deepEqual(urls.map(url=>url.pathname),['/api/v2/organizations/org-example','/api/v2/auth',
    '/api/v2/organizations/org-example/members','/api/v2/consumption_history/v2/projects'])
  for (const membership of [{member:{...member,role:'member'},user},{member:{...member,user_id:uuid},user},
    {member:{...member,org_id:'org-other'},user},{member,user:{...user,deactivated_at:'2026-11-01T00:00:00Z'}},
    {member},{member:{...member,joined_at:'unknown'},user}]) {
    assert.deepEqual(await read([],org,[],auth,{members:[membership]}),{state:'scope_required'})
  }
})

test('manual scope reads preserve upstream status and retry deadlines',async () => {
  const limited = () => new Response(null,{status:429,headers:{'retry-after':'120'}})
  for (const [auth,proof] of [[limited(),inventory],[orgKey,limited()],
    [{auth_method:'api_key_user',account_id:uuid},limited()]]) {
    await assert.rejects(()=>read([],org,[],auth,proof),
      (error:unknown)=>error instanceof ProviderError && error.code==='rate_limited' && error.httpStatus===429 && error.retryAt! > 0)
  }
  await assert.rejects(()=>read([],org,[],orgKey,Response.json(inventory,{status:206})),{code:'invalid_response'})
})

const readPaid = (projects:unknown[]) => read([{projects}],org,[],orgKey,inventory,true)

test('paid evidence reads eight meters together and retains exact values and gaps on the selected UTC grid',async () => {
  const metrics = [
    {metric_name:'compute_unit_seconds',value:0},
    {metric_name:'root_branch_bytes_month',value:12345},
    {metric_name:'child_branch_bytes_month',value:12346},
    {metric_name:'instant_restore_bytes_month',value:0},
    {metric_name:'snapshot_storage_bytes_month',value:0.5},
    {metric_name:'object_storage_bytes_month',value:0},
    {metric_name:'public_network_transfer_bytes',value:12347},
    {metric_name:'private_network_transfer_bytes',value:0},
    {metric_name:'functions_egress_bytes',value:500},
    {metric_name:'object_storage_network_transfer_bytes',value:600}
  ]
  const payload = JSON.stringify({projects:[project('a',{consumption:[{...buckets[1],metrics}]})]})
    .replace('"value":12345','"value":900719925474099312345.000000000001')
    .replace('"value":12346','"value":1.2346e-15')
    .replace('"value":12347','"value":9.00719925474099301e17')
  const urls:URL[] = []
  const result = await read([new Response(payload,{headers:{'content-type':'application/json'}})],
    org,urls,orgKey,inventory,true)
  assert.equal(urls.length,4)
  assert.deepEqual(result,{state:'ready',plan:'launch',periodStart:start,periodEnd:null,projects:[{id:'a',daily:[
    {date:'2026-12-01',cuSeconds:null,storage:{},transfer:{publicBytes:null,privateBytes:null}},
    {date:'2026-12-02',cuSeconds:'0',transfer:{publicBytes:'900719925474099301',privateBytes:'0'},storage:{
      root_branch_bytes_month:'900719925474099312345.000000000001',child_branch_bytes_month:'0.0000000000000012346',
      instant_restore_bytes_month:'0',snapshot_storage_bytes_month:'0.5',object_storage_bytes_month:'0'
    }}
  ]}]})
})

test('a repeated or invalid paid meter suppresses only its own cell including duplicate zero and invalid-first entries',async () => {
  const metrics = [
    {metric_name:'compute_unit_seconds',value:10},{metric_name:'compute_unit_seconds',value:10},
    {metric_name:'root_branch_bytes_month',value:'9'},{metric_name:'root_branch_bytes_month',value:9},
    {metric_name:'child_branch_bytes_month',value:-0.01},{metric_name:'instant_restore_bytes_month',value:'0'},
    {metric_name:'snapshot_storage_bytes_month',value:0},{metric_name:'snapshot_storage_bytes_month',value:0},
    {metric_name:'object_storage_bytes_month',value:2.5}
  ]
  const result = await readPaid([project('a',{consumption:[
    {...buckets[0],metrics},{...buckets[1],metrics:[{metric_name:'compute_unit_seconds',value:-2},
      {metric_name:'root_branch_bytes_month',value:0},{metric_name:'child_branch_bytes_month',value:null}]}
  ]})])
  assert.deepEqual(result,{state:'ready',plan:'launch',periodStart:start,periodEnd:null,projects:[{id:'a',daily:[
    {date:'2026-12-01',cuSeconds:null,storage:{object_storage_bytes_month:'2.5'},transfer:{publicBytes:null,privateBytes:null}},
    {date:'2026-12-02',cuSeconds:null,storage:{root_branch_bytes_month:'0'},transfer:{publicBytes:null,privateBytes:null}}
  ]}]})
})

test('missing, duplicate, negative, fractional, or malformed transfer counts affect only their own daily meter',async () => {
  const publicMeter = 'public_network_transfer_bytes'
  const privateMeter = 'private_network_transfer_bytes'
  const otherMeters = [{metric_name:'compute_unit_seconds',value:5},{metric_name:'object_storage_bytes_month',value:0.25}]
  for (const values of [[],[0,0],['0',0],[-1],[1.5],['1'],[null],[{}]]) {
    const invalid = (name:string) => values.map(value=>({metric_name:name,value}))
    const result = await readPaid([project('a',{consumption:[
      {...buckets[0],metrics:[...otherMeters,...invalid(publicMeter),{metric_name:privateMeter,value:7}]},
      {...buckets[1],metrics:[...otherMeters,...invalid(privateMeter),{metric_name:publicMeter,value:3}]}
    ]})])
    assert.deepEqual(result,{state:'ready',plan:'launch',periodStart:start,periodEnd:null,projects:[{id:'a',daily:[
      {date:'2026-12-01',cuSeconds:'5',storage:{object_storage_bytes_month:'0.25'},transfer:{publicBytes:null,privateBytes:'7'}},
      {date:'2026-12-02',cuSeconds:'5',storage:{object_storage_bytes_month:'0.25'},transfer:{publicBytes:'3',privateBytes:null}}
    ]}]})
  }
})

test('combined evidence still withholds malformed day grids, inconsistent terms, and unproven organization access',async () => {
  for (const consumption of [[buckets[0],buckets[0]],[{...buckets[0],timeframe_end:buckets[1]!.timeframe_end}],
    [{...buckets[0],metrics:{}}],undefined]) {
    assert.deepEqual(await readPaid([project('a',{consumption})]),{state:'incomplete'})
  }
  assert.deepEqual(await readPaid([project('a',{period_plan:'scale'})]),{state:'mixed_period'})
  const urls:URL[] = []
  assert.deepEqual(await read([],org,urls,orgKey,{projects:[inventory.projects[0]]},true),{state:'scope_required'})
  assert.equal(urls.length,3)
})
