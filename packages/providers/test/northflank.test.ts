import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'

const now = '2026-11-19T12:00:00.000Z'
const date = '2026-11-18'
const start = Date.parse(date + 'T00:00:00Z') / 1000
const end = start + 86_400
const key = {apiKey:'fixture-key'}
const unit = 'days'
const scope = {entityType:'team',entityId:'6a4fe0430b00ac5d35e452c3'}
const day = {timestamp:start,period:{start,end},currency:'nzd',total:0,
  paas:{usage:{vcpuHours:0.125,memoryGiBHours:12.5,storageGiBHours:0,gpuSpotHours:0,gpuOnDemandHours:1,
    build:{vcpuHours:0.1,memoryGiBHours:0.95,duration:300},run:{vcpuHours:0.025,memoryGiBHours:11.55,duration:1000}}},
  byoc:{usage:{vcpuHours:1,memoryGiBHours:2,gpuMemoryGiBHours:3,clusterHours:4}},
  egressIp:{usage:{hours:0.25}},loadBalancer:{usage:{hours:0}}}
const usage = {data:{granularity:'day',window:{start,end},usage:[day]},pagination:{count:1,hasNextPage:false,unit}}
const credits = {data:{currency:'eur',total:{available:5,pending:0},grants:{available:5,pending:0},
  customerBalance:{amount:-2.75},lastSyncedAt:'2026-11-19T10:00:00Z'}}
const invoice = {id:'ABCD-1',status:'paid',total:12.345,currency:'jpy',period:{start,end}}
const page = (invoices:unknown[],cursor?:string) => ({data:{invoices},pagination:{count:invoices.length,hasNextPage:Boolean(cursor),cursor}})
type Fixture = {usage?:unknown; credit?:unknown; invoices?:(cursor:string|null) => unknown}
function fixture(values:Fixture = {}, routes:string[] = []):typeof fetch {
  return async(input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.northflank.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-key')
    routes.push(url.pathname)
    const params = url.searchParams
    let result:unknown
    switch (url.pathname) {
      case '/v1/billing/usage':
        assert.deepEqual(Object.fromEntries(params),{granularity:'day',removeLegacyFields:'true',startTime:String(start),endTime:String(end)})
        result = values.usage ?? usage
        break
      case '/v1/billing/invoices':
        assert.equal(params.get('removeLegacyFields'),'true')
        assert.equal(params.get('perPage'),'50')
        result = values.invoices?.(params.get('cursor')) ?? page([invoice])
        break
      case '/v1/billing/credit-balance':
        assert.equal(url.search,'')
        result = values.credit ?? credits
        break
      default: assert.fail(url.href)
    }
    return result instanceof Response ? result : Response.json(result)
  }
}
const snapshot = (values:Fixture = {}) => collectProviderPage('northflank',key,now,undefined,fixture(values))
const history = (report:unknown, routes:string[] = []) => collectProviderHistory('northflank',key,date,now,fixture({usage:report},routes))
const entries = (points:Awaited<ReturnType<typeof snapshot>>['observations']) =>
  Object.fromEntries(points.map(p=>[p.metricId.slice('northflank.'.length),[p.value,p.currency ?? p.unit]]))

test('Northflank imports a single closed UTC date with reported original spend and separate native usage dimensions', async () => {
  const routes:string[] = []
  const result = await history(usage,routes)
  assert.deepEqual(routes,['/v1/billing/usage'])
  assert.deepEqual(entries(result.observations),{
    daily_cost:['0','NZD'],paas_vcpu_hours:['0.125','vcpu_hours'],paas_memory_gib_hours:['12.5','gib_hours'],
    paas_storage_gib_hours:['0','gib_hours'],paas_spot_gpu_hours:['0','gpu_hours'],paas_on_demand_gpu_hours:['1','gpu_hours'],
    paas_build_vcpu_hours:['0.1','vcpu_hours'],paas_build_memory_gib_hours:['0.95','gib_hours'],paas_build_seconds:['300','seconds'],
    paas_run_vcpu_hours:['0.025','vcpu_hours'],paas_run_memory_gib_hours:['11.55','gib_hours'],paas_run_seconds:['1000','seconds'],
    byoc_vcpu_hours:['1','vcpu_hours'],byoc_memory_gib_hours:['2','gib_hours'],byoc_gpu_memory_gib_hours:['3','gib_hours'],
    byoc_cluster_hours:['4','hours'],egress_ip_hours:['0.25','hours'],load_balancer_hours:['0','hours']
  })
  for (const row of result.observations) {
    assert.equal(row.observedAt,now)
    assert.equal(row.coverage,'account')
    assert.equal(row.periodStart,new Date(start*1000).toISOString())
    assert.equal(row.periodEnd,new Date(end*1000).toISOString())
    assert.equal(row.costEvidence,undefined)
  }
})

test('Northflank team usage survives a billing-customer credit refusal and scoped invoice list', async () => {
  const result = await snapshot({usage:{...usage,data:{...usage.data,scope,usage:[{timestamp:start,currency:'nzd',total:3,paas:day.paas}]}},
    credit:new Response(null,{status:403}),invoices:()=>page([{...invoice,scope,total:undefined}])})
  assert.equal(result.error,undefined)
  assert.equal(result.observations[0]?.metricId,'northflank.team_daily_cost')
  assert.equal(result.observations[0]?.kind,'gauge')
  assert.ok(result.observations.every(row=>row.coverage === 'resource' && row.resourceId === 'team/'+scope.entityId))
  assert.ok(result.sources?.some(source=>source.id === 'northflank-credit-balance' && source.error === 'unauthorized'))
})

test('Northflank uses original credit and invoice currencies, reads opaque cursor and excludes withdrawn documents', async () => {
  const next = '6a4fdfef0b00ac5d35e452c1'
  const cursors:(string|null)[] = []
  const result = await snapshot({invoices:cursor=>{
    cursors.push(cursor)
    return cursor ? page([{...invoice,id:'ABCD-2',status:'open',total:0},{...invoice,id:'X',status:'void'}]) : page([invoice],next)
  }})
  assert.deepEqual(cursors,[null,next])
  assert.deepEqual(result.observations.filter(p=>p.metricId.endsWith('.invoice_total')).map(p=>[p.resourceId,p.value,p.currency,p.kind]),
    [['invoice/ABCD-1','12.345','JPY','gauge'],['invoice/ABCD-2','0','JPY','gauge']])
  assert.deepEqual(entries(result.observations.filter(p=>p.periodStart == null)),{
    available_credit:['5','EUR'],pending_credit:['0','EUR'],available_grant_credit:['5','EUR'],pending_grant_credit:['0','EUR'],
    customer_balance_adjustment:['-2.75','EUR']
  })
})

test('Northflank accepts an empty past day without a returned window and distinguishes an absent amount from zero', async () => {
  const empty = await history({data:{granularity:'day',usage:[]},pagination:{hasNextPage:false,count:0}})
  assert.equal(empty.observations.length,0)
  assert.deepEqual(empty.sources,[{id:'northflank-daily-usage',status:'no_data'}])
  const onlyUnits = await history({...usage,data:{...usage.data,usage:[{timestamp:start,paas:{usage:{vcpuHours:0}}}]}})
  assert.deepEqual(entries(onlyUnits.observations),{paas_vcpu_hours:['0','vcpu_hours']})
  const partial = await snapshot({credit:{data:{currency:'cad',grants:{available:0}}}})
  assert.deepEqual(entries(partial.observations.filter(p=>p.periodStart == null)),{available_grant_credit:['0','CAD']})
})

test('Northflank rejects inconsistent periods, scope, quantity, count and units on usage history', async () => {
  const changedRow = (overrides:Record<string,unknown>) => ({...usage,data:{...usage.data,usage:[{...day,...overrides}]}})
  for (const value of [
    changedRow({timestamp:end}),changedRow({period:{start:start+1,end}}),changedRow({currency:'INVALID'}),
    changedRow({paas:{usage:{vcpuHours:-1}}}),changedRow({total:'unknown'}),
    {...usage,data:{...usage.data,scope:{entityType:'project',entityId:'x'}}},
    {...usage,data:{...usage.data,scope}},
    {...usage,data:{...usage.data,window:{start,end:end-1}}},
    {...usage,pagination:{count:2,hasNextPage:false}}, {...usage,pagination:{count:1,hasNextPage:true}},
    {...usage,pagination:{count:1,hasNextPage:false,unit:'hours'}}
  ]) await assert.rejects(history(value),{code:'invalid_response'})
})

test('Northflank suppresses incomplete invoice lists while retaining working independent sources', async () => {
  const cursor = '6a4fdfef0b00ac5d35e452c1'
  for (const invoices of [
    () => ({data:{invoices:[invoice]}}),() => page([invoice,invoice]),
    () => ({...page([invoice]),pagination:{count:2,hasNextPage:false}}),
    () => page([invoice],'short'),() => page([invoice],cursor),
    () => page([{...invoice,status:'unknown'}]),() => page([{...invoice,period:{start:end,end:start}}]),
    () => page([{...invoice,scope}])
  ]) {
    const result = await snapshot({invoices})
    assert.equal(result.error,'invalid_response')
    assert.ok(result.observations.every(p=>p.metricId !== 'northflank.invoice_total'))
    assert.ok(result.observations.some(p=>p.metricId === 'northflank.daily_cost'))
  }
  let requests = 0
  const exhausted = await snapshot({invoices:()=>page([{...invoice,id:'invoice-'+(++requests)}],String(requests).padStart(24,'0'))})
  assert.equal(requests,4)
  assert.equal(exhausted.error,'invalid_response')
  assert.ok(exhausted.observations.every(p=>p.metricId !== 'northflank.invoice_total'))
})

test('Northflank rejects negative spendable credit and a future credit synchronization time', async () => {
  for (const data of [{...credits.data,total:{available:-1}},{...credits.data,lastSyncedAt:'2027-01-01T00:00:00Z'}]) {
    assert.equal((await snapshot({credit:{data}})).error,'invalid_response')
  }
})

test('Northflank accepts only full responses and interprets the throttle reset as relative seconds', async () => {
  await assert.rejects(history(Response.json(usage,{status:206})),{code:'invalid_response'})
  await assert.rejects(history(new Response(null,{status:401})),{code:'unauthorized'})
  const before = Date.now()
  const throttled = await snapshot({invoices:()=>new Response(null,{status:429,headers:{'x-ratelimit-reset':'20'}})})
  assert.equal(throttled.error,'rate_limited')
  assert.ok(throttled.retryAt && throttled.retryAt >= before+20000 && throttled.retryAt <= Date.now()+20000)
  assert.ok(throttled.observations.some(p=>p.metricId === 'northflank.available_credit'))
})

test('Northflank rejects malformed envelope and unauthorized cross-scope list without losing peer reports', async () => {
  for (const invoices of [
    () => [invoice],
    () => page([invoice,{...invoice,id:'TEAM',scope,total:undefined}]),
    () => page([{...invoice,currency:'invalid'}]),
    () => page([{...invoice,id:''}])
  ]) {
    const result = await snapshot({invoices})
    assert.equal(result.error,'invalid_response')
    assert.ok(result.observations.some(p=>p.metricId === 'northflank.daily_cost'))
    assert.ok(result.observations.every(p=>p.metricId !== 'northflank.invoice_total'))
  }
})

test('Northflank refreshes only successful snapshot reports including empty lists', async () => {
  const empty = {data:{granularity:'day',usage:[]},pagination:{hasNextPage:false,count:0}}
  const cleared = await snapshot({usage:empty,invoices:()=>page([]),credit:new Response(null,{status:403})})
  assert.ok(cleared.refreshMetricIds?.includes('northflank.daily_cost'))
  assert.ok(cleared.refreshMetricIds?.includes('northflank.paas_build_seconds'))
  assert.ok(cleared.refreshMetricIds?.includes('northflank.invoice_total'))
  assert.ok(!cleared.refreshMetricIds?.includes('northflank.available_credit'))
  const interrupted = await snapshot({invoices:()=>({data:{invoices:[invoice]}})})
  assert.ok(interrupted.refreshMetricIds?.includes('northflank.pending_grant_credit'))
  assert.ok(!interrupted.refreshMetricIds?.includes('northflank.invoice_total'))
})

test('Northflank preserves native category prices as separate gauges, including a team PaaS breakdown', async () => {
  const row = {timestamp:start,currency:'gbp',total:12.37,
    paas:{price:{total:8,cpu:0,memory:3.33333,storage:2,gpu:2.667}},
    byoc:{price:{total:3.57,vcpu:1,memory:0.5,gpuMemory:1.99,cluster:0.081}},
    egressIp:{price:{total:0.8}},loadBalancer:{price:{total:0}}}
  const costReport = (entry:unknown,team?:unknown) => ({...usage,data:{...usage.data,scope:team,usage:[entry]}})
  const full = await history(costReport(row))
  assert.deepEqual(entries(full.observations),{
    daily_cost:['12.37','GBP'],paas_cost:['8','GBP'],paas_cpu_cost:['0','GBP'],paas_memory_cost:['3.33333','GBP'],
    paas_storage_cost:['2','GBP'],paas_gpu_cost:['2.667','GBP'],byoc_cost:['3.57','GBP'],byoc_vcpu_cost:['1','GBP'],
    byoc_memory_cost:['0.5','GBP'],byoc_gpu_memory_cost:['1.99','GBP'],byoc_cluster_cost:['0.081','GBP'],
    egress_ip_cost:['0.8','GBP'],load_balancer_cost:['0','GBP']
  })
  assert.ok(full.observations.slice(1).every(p=>p.kind === 'gauge' && p.coverage === 'account' && p.costEvidence === undefined))
  const team = await history(costReport({timestamp:start,currency:'eur',paas:{price:{cpu:0}},loadBalancer:null},scope))
  assert.deepEqual(entries(team.observations),{paas_cpu_cost:['0','EUR']})
  assert.equal(team.observations[0]?.coverage,'resource')
  assert.equal(team.observations[0]?.resourceId,'team/'+scope.entityId)
  await assert.rejects(history(costReport({timestamp:start,currency:'nzd',byoc:{price:{total:0}}},scope)),{code:'invalid_response'})
  await assert.rejects(history(costReport({timestamp:start,paas:{price:{cpu:0}}})),{code:'invalid_response'})
})
