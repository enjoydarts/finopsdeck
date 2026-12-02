import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderHistory,collectProviderPage,collectTursoAccountReports,collectTursoResourcePage,findProvider,listTursoResources} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const manifest = findProvider('turso')!
const values = {apiKey:'fixture',organization:'sample-org',databaseId:'previous-db'}
const first = '0eb771dd-6906-11ee-8553-eaa7715aeaf2'
const second = '0eb771dd-6906-11ee-8553-eaa7715aeaf3'
const observedAt = '2026-11-30T12:00:00.000Z'

test('Turso discovers all visible databases and opens their dated reports using stable database IDs', async () => {
  const {resources,sources} = await listTursoResources(manifest,values,observedAt,async input => {
    assert.equal(new URL(String(input)).pathname,'/v1/organizations/sample-org/databases')
    return Response.json({databases:[{DbId:first,Name:'renamed-db'},{DbId:second,Name:'other-db'}]})
  })
  assert.deepEqual(resources,[{id:'database/'+first,name:'renamed-db'},{id:'database/'+second,name:'other-db'}])
  assert.deepEqual(sources,[{id:'turso-database-inventory',status:'available'}])
  const page = await collectTursoResourcePage(manifest,values,resources.map(resource => resource.id),observedAt,{
    names:new Map(resources.map(resource => [resource.id,resource.name])),date:'2026-11-20',fetcher:async input => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('from'),'2026-11-20T00:00:00.000Z')
      assert.equal(url.searchParams.get('to'),'2026-11-21T00:00:00.000Z')
      if (url.pathname.endsWith('/other-db/usage')) {
        return Response.json({database:{uuid:first,total:{rows_read:99,rows_written:0,bytes_synced:0}}})
      }
      assert.ok(url.pathname.endsWith('/renamed-db/usage'))
      return Response.json({database:{uuid:first,total:{rows_read:0,rows_written:2,bytes_synced:1}}})
    }
  })
  assert.equal(page.error,'invalid_response')
  assert.deepEqual(page.observations.map(point=>[point.resourceId,point.value]),
    ['0','2','1'].map(value=>['database/'+first,value]))
})

const authorized={apiKey:'fixture',organization:'sample-org'}
const fixture=(u:URL):unknown=>{
  if(u.pathname.endsWith('/databases')) return {databases:[{DbId:first,Name:'sample-db'}]}
  if(u.pathname.endsWith('/sample-db/usage')) return {database:{uuid:first,total:{rows_read:9,rows_written:3,bytes_synced:0,storage_bytes:8},
    instances:[{uuid:second,usage:{rows_read:9,rows_written:3,bytes_synced:0,storage_bytes:8}}]}}
  if(u.pathname.endsWith('/usage')) return {organization:{uuid:first,usage:{rows_read:44,storage_bytes:0}}}
  if(u.pathname.endsWith('/plans')) return {plans:[{name:'starter',quotas:{databases:null,rowsRead:4}},{name:'scaler',quotas:{rowsRead:88,bytesSynced:0}}]}
  if(u.pathname.endsWith('/subscription')) return {subscription:{name:'Public display title',plan:'scaler',timeline:'monthly',overages:false}}
  if(u.searchParams.get('type')==='issued') return {invoices:[{invoice_number:'I-1',amount_due:'9007199254740993.25',paid_at:null,invoice_pdf:'https://private.example/file'}]}
  if(u.searchParams.get('type')==='upcoming') return {invoices:[{amount_due:'0.09'}]}
  throw new Error(u.pathname)
}
const http=(body:(u:URL)=>unknown):typeof fetch=>async(input,init)=>{
  const u=new URL(String(input))
  assert.equal(u.origin,'https://api.turso.tech')
  assert.equal(init?.method,'GET')
  assert.equal(init?.redirect,'manual')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
  const data=body(u)
  return data instanceof Response?data:Response.json(data)
}
test('Turso joins only the subscribed plan, keeps current organization usage separate, and preserves native USD receivables',async()=>{
  const page=await collectProviderPage('turso',authorized,observedAt,undefined,http(fixture))
  assert.equal(page.error,undefined)
  const readings=(key:string)=>page.observations.filter(p=>p.metricId==='turso.'+key)
  assert.equal(readings('subscription_overages_enabled')[0]?.value,'0')
  assert.equal(readings('subscription_active_plan')[0]?.resourceId,'organization/sample-org/plan/scaler/term/monthly')
  assert.equal(readings('active_plan_rows_read_limit')[0]?.value,'88')
  assert.equal(readings('active_plan_rows_read_limit')[0]?.resetAt,'2026-12-01T00:00:00.000Z')
  assert.equal(readings('plan_rows_read_limit').length,2)
  assert.deepEqual(readings('plan_bytes_synced_limit').map(p=>[p.value,p.quotaLimitKind]),[['0','unlimited']])
  assert.deepEqual(readings('active_plan_bytes_synced_limit').map(p=>[p.value,p.quotaLimitKind]),[['0','unlimited']])
  assert.equal(readings('plan_database_limit').length,0)
  const used=readings('organization_rows_read')[0]!
  assert.equal(used.quotaAccountId,first)
  assert.deepEqual([used.value,used.resetAt,used.periodStart],['44','2026-12-01T00:00:00.000Z','2026-11-01T00:00:00.000Z'])
  assert.equal(readings('organization_storage_bytes')[0]?.periodStart,undefined)
  const invoice=readings('issued_invoice_amount')[0]!
  assert.deepEqual([invoice.value,invoice.currency,invoice.resourceId,invoice.quality,invoice.periodStart,invoice.reportedDate,invoice.costEvidence],
    ['9007199254740993.25','USD','organization/sample-org/invoice/I-1','actual',undefined,undefined,undefined])
  assert.equal(readings('upcoming_invoice_amount')[0]?.quality,'estimated')
  assert.equal(readings('outstanding_invoice_amount').length,0)
  assert.ok(!JSON.stringify(page).includes('private.example'))
  assert.ok(page.sources?.some(s=>s.id==='turso-issued-invoices'&&s.status==='available'))
})

test('Turso applies the CLI overages plan suffix rule and keeps a limit undated when that usage source is unavailable',async()=>{
  const page=await collectTursoAccountReports(manifest,authorized,observedAt,{fetcher:http(u=>{
    if(u.pathname.endsWith('/subscription')) return {subscription:{plan:'scaler_overages',timeline:'yearly',overages:true}}
    if(u.pathname.endsWith('/usage')) return new Response('',{status:403})
    return fixture(u)
  })})
  const quota=page.observations.find(p=>p.metricId==='turso.active_plan_rows_read_limit')
  assert.deepEqual(quota&&[quota.value,quota.periodStart,quota.periodEnd,quota.resetAt],['88',undefined,undefined,undefined])
})

test('Turso records current-cycle database and instance drilldowns separately and retains organization usage if optional detail is malformed',async()=>{
  const usage={rows_read:4,rows_written:2,bytes_synced:0,storage_bytes:6}
  const db={uuid:first,total:usage,instances:[{uuid:second,usage}]}
  const read=(databases:unknown)=>collectTursoAccountReports(manifest,authorized,observedAt,{fetcher:http(u=>u.pathname.endsWith('/usage')?
    {organization:{uuid:first,usage:{rows_read:8},databases}}:fixture(u))})
  const page=await read([db])
  assert.equal(page.sources?.find(s=>s.id==='turso-org-database-usage')?.status,'available')
  const combined=await collectProviderPage('turso',authorized,observedAt,undefined,http(u=>u.pathname.endsWith('/organizations/sample-org/usage')?
    {organization:{uuid:first,usage:{rows_read:8},databases:[db]}}:fixture(u)))
  assert.ok(combined.refreshResourceMetrics?.some(r=>r.metricIds.includes('turso.daily_instance_rows_read')))
  assert.ok(combined.refreshResourceMetrics?.some(r=>r.metricIds.includes('turso.cycle_instance_rows_read')))
  for(const [scope,id] of [['database','database/'+first],['instance','database/'+first+'/instance/'+second]]){
    for(const [field,value] of Object.entries(usage)){
      const point=page.observations.find(o=>o.metricId==='turso.cycle_'+scope+'_'+field)
      assert.deepEqual(point&&[point.value,point.resourceId,point.coverage,point.periodStart],
        [String(value),id,'resource',field==='storage_bytes'?undefined:'2026-11-01T00:00:00.000Z'])
    }
  }
  for(const invalid of [[db,db],[{...db,instances:[{uuid:second,usage},{uuid:second,usage}]}],{},null]){
    const p=await read(invalid)
    assert.equal(p.observations.find(o=>o.metricId==='turso.organization_rows_read')?.value,'8')
    assert.ok(!p.observations.some(o=>o.metricId.startsWith('turso.cycle_')))
    assert.equal(p.sources?.find(s=>s.id==='turso-org-database-usage')?.status,invalid===null?'no_data':'unavailable')
  }
})

test('Turso requests a fixed database day and dates live organization usage on receipt for late queue jobs',async()=>{
  const receipt='2026-12-01T00:00:02.000Z'
  for(const creds of [authorized,{...authorized,databaseId:'sample-db'}]){
    const p=await collectProviderPage('turso',creds,observedAt,undefined,http(fixture),()=>receipt)
    const lookup=(key:string)=>p.observations.find(o=>o.metricId==='turso.'+key)
    assert.equal(lookup('organization_rows_read')?.periodStart,'2026-12-01T00:00:00.000Z')
    assert.equal(lookup('active_plan_rows_read_limit')?.resetAt,'2027-01-01T00:00:00.000Z')
    assert.equal(lookup('daily_rows_read')?.periodEnd,'2026-11-30T00:00:00.000Z')
  }
})

test('Turso retains independent account and database reads after access denial or incomplete inventory',async()=>{
  for(const endpoint of ['/databases','/plans','/subscription','/invoices']){
    const page=await collectProviderPage('turso',authorized,observedAt,undefined,http(u=>u.pathname.endsWith(endpoint)?
      new Response('',{status:403}):fixture(u)))
    assert.ok(page.observations.some(p=>p.metricId==='turso.organization_rows_read'))
    if(endpoint!=='/databases') assert.ok(page.observations.some(p=>p.metricId==='turso.daily_rows_read'))
    else assert.equal(page.resources,undefined)
    if(endpoint==='/plans'||endpoint==='/subscription') assert.ok(!page.observations.some(p=>p.metricId.startsWith('turso.active_plan_')))
    assert.ok(page.sources?.some(s=>s.status==='unavailable'&&s.error==='unauthorized'))
  }
})

test('Turso validates the invoice schema and distinguishes an empty invoice list from zero dollars',async()=>{
  for(const data of [{invoices:[{invoice_number:'A',amount_due:123}]},{invoices:[{invoice_number:'A',amount_due:'1',currency:'EUR'}]},
    {invoices:[{invoice_number:'A',amount_due:'2',paid_at:'tomorrow'}]},
    {invoices:[{invoice_number:'A',amount_due:'2'},{invoice_number:'A',amount_due:'3'}]},
    {invoices:[{invoice_number:'A',amount_due:'2'}],next_cursor:'incomplete'}]){
    const p=await collectTursoAccountReports(manifest,authorized,observedAt,{fetcher:http(u=>u.searchParams.get('type')==='issued'?data:fixture(u))})
    assert.deepEqual(p.sources?.find(s=>s.id==='turso-issued-invoices'),{id:'turso-issued-invoices',status:'unavailable',error:'invalid_response'})
    assert.ok(!p.observations.some(o=>o.metricId==='turso.issued_invoice_amount'))
  }
  const p=await collectTursoAccountReports(manifest,authorized,observedAt,{fetcher:http(u=>u.pathname.endsWith('/invoices')?{invoices:[]}:fixture(u))})
  assert.equal(p.sources?.find(s=>s.id==='turso-issued-invoices')?.status,'no_data')
  assert.equal(p.sources?.find(s=>s.id==='turso-upcoming-invoice')?.status,'no_data')
  assert.ok(!p.observations.some(o=>o.metricId.includes('invoice')))
})

test('Turso retires derived limits after a confirmed subscription when the plan catalogue cannot be read',async()=>{
  const page=await collectTursoAccountReports(manifest,authorized,observedAt,{fetcher:http(u=>u.pathname.endsWith('/plans')?new Response('',{status:403}):fixture(u))})
  assert.ok(page.observations.some(o=>o.metricId==='turso.subscription_active_plan'))
  assert.ok(!page.observations.some(o=>o.metricId.startsWith('turso.active_plan_')))
  assert.ok(page.refreshMetricIds?.includes('turso.active_plan_rows_read_limit'))
  assert.ok(page.refreshMetricIds?.includes('turso.active_plan_database_limit'))
})

test('Turso refreshes only confirmed instance arrays for successful snapshot databases',async()=>{
  const expected={resourceId:'database/'+first+'/instance',descendants:true,metricIds:
    ['rows_read','rows_written','bytes_synced','storage_bytes'].map(key=>'turso.daily_instance_'+key)}
  const total={rows_read:3},instance={uuid:second,usage:{rows_read:3}}
  for(const [instances,shouldRefresh] of [[[],true],[[instance],true],[null,false],[undefined,false],[[instance,instance],false]] as const){
    const fetcher=http(u=>u.pathname.endsWith('/sample-db/usage')?{database:{uuid:first,total,instances}}:fixture(u))
    for(const credentials of [authorized,{...authorized,databaseId:'sample-db'}]){
      const page=await collectProviderPage('turso',credentials,observedAt,undefined,fetcher)
      assert.deepEqual(page.refreshResourceMetrics??[],shouldRefresh?[expected]:[])
    }
    const history=await collectProviderHistory('turso',authorized,'2026-11-20',observedAt,fetcher)
    assert.deepEqual(history.refreshResourceMetrics??[],[])
  }
})

test('Turso uses the historical database UUID and native per-instance readings, verifying ownership and unique dimensions',async()=>{
  const calls:URL[]=[]
  const p=await collectProviderHistory('turso',authorized,'2026-11-20',observedAt,http(u=>{calls.push(u);return fixture(u)}))
  assert.ok(calls.every(u=>u.pathname.includes('/databases')))
  const instance=p.observations.find(o=>o.metricId==='turso.daily_instance_bytes_synced')
  assert.deepEqual(instance&&[instance.resourceId,instance.value,instance.unit,instance.periodStart,instance.observedAt],
    ['database/'+first+'/instance/'+second,'0','bytes','2026-11-20T00:00:00.000Z',observedAt])
  for(const invalid of [
    {uuid:first,total:{rows_read:-1,rows_written:0,bytes_synced:0}},
    {uuid:first,total:{rows_read:1,rows_written:0,bytes_synced:0},instances:[{uuid:second,usage:{rows_read:0}},{uuid:second,usage:{rows_read:1}}]},
    {uuid:second,total:{rows_read:1,rows_written:0,bytes_synced:0}},
    {uuid:first,total:{rows_read:1,rows_written:0,bytes_synced:0},error:'partial'},
    {uuid:first,total:{rows_read:1,rows_written:0,bytes_synced:0},has_next_page:true},
    {uuid:first,total:{rows_read:1,rows_written:0,bytes_synced:0},success:false}]){
    const page=await collectTursoResourcePage(manifest,authorized,['database/'+first],observedAt,{names:new Map([['database/'+first,'sample-db']]),
      fetcher:http(()=>({database:invalid}))})
    assert.equal(page.error,'invalid_response')
    assert.deepEqual(page.observations,[])
  }
})

test('Turso fixed GET transport rejects alternate paths, incomplete lists and continuation hints',async()=>{
  assert.throws(()=>createProviderHttp(manifest,{path:'/v1/organizations/{organization}/secrets',auth:'bearer'},authorized,http(fixture),undefined,observedAt),
    {code:'invalid_manifest'})
  for(const result of [new Response('{"databases":[]}',{status:206,headers:{'content-type':'application/json'}}),
    new Response('{"databases":[],"databases":[]}',{headers:{'content-type':'application/json'}}),
    Response.json({databases:[]},{headers:{link:'</more>; rel="prev next"'}}),{databases:[],next_cursor:'token'},{databases:[],errors:[]}]){
    await assert.rejects(listTursoResources(manifest,authorized,observedAt,http(()=>result)),{code:'invalid_response'})
  }
})
