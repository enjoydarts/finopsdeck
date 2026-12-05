import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {syncProviderPage} from '../src/index.ts'
import {readCloudflareWorkersSubscription} from '../cloudflare/workers-subscription.ts'

const manifest = findProvider('cloudflare')!
const credentials = {accountId:'a1234567890bcdefa1234567890bcdef',apiKey:'fixture-cloudflare-key'}
const id = 'WORKERSFIXTURE1234'
const now = '2026-12-04T00:00:00.000Z'
const plan = {id:'WORKERS_PAID',is_contract:false,externally_managed:false,scope:'account'}
const subscription = {id,state:'Paid',frequency:'monthly',rate_plan:plan,
  current_period_start:'2026-12-01T10:00:00+01:00',current_period_end:'2027-01-01T10:00:00+01:00'}
const response = (result:unknown) => Response.json({success:true,errors:[],result})
const read = (result:unknown, at = now) => readCloudflareWorkersSubscription(manifest,credentials,id,at,async()=>response(result))

test('Cloudflare checks the exact account subscription over a scoped one-shot GET',async()=>{
  let calls=0
  const evidence=await readCloudflareWorkersSubscription(manifest,credentials,id,now,async (input,init)=>{
    calls++
    assert.equal(String(input),'https://api.cloudflare.com/client/v4/accounts/'+credentials.accountId+'/subscriptions/'+id)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+credentials.apiKey)
    return response(subscription)
  })
  assert.equal(calls,1)
  assert.deepEqual(evidence,{state:'confirmed',subscription:{id,periodStart:'2026-12-01T09:00:00.000Z',
    periodEnd:'2027-01-01T09:00:00.000Z'}})
})

test('only a bound, active, full monthly Workers Paid subscription confirms the allowance',async()=>{
  for(const result of [
    {...subscription,state:'Cancelled'}, {...subscription,state:'Expired'},
    {...subscription,rate_plan:{...plan,id:'PARTNERS_WORKERS_ENT'}},
    {...subscription,rate_plan:{...plan,is_contract:true}},
    {...subscription,rate_plan:{...plan,externally_managed:true}},
    {...subscription,rate_plan:{...plan,scope:'zone'}}, {...subscription,frequency:'yearly'}
  ]) assert.deepEqual(await read(result),{state:'ineligible'})
  assert.deepEqual(await read(subscription,'2027-01-01T09:00:00.000Z'),{state:'ineligible'})
  assert.deepEqual(await read(subscription,'2026-12-01T09:00:00.000Z'),{state:'confirmed',subscription:{id,
    periodStart:'2026-12-01T09:00:00.000Z',periodEnd:'2027-01-01T09:00:00.000Z'}})
  for(const result of [
    {...subscription,state:undefined}, {...subscription,frequency:undefined},
    {...subscription,current_period_end:undefined},
    {...subscription,current_period_end:'2026-12-15T09:00:00Z'},
    {...subscription,current_period_end:'2026-12-30T09:00:00Z'},
    {...subscription,current_period_start:'2026-12-01T09:00:00.000001Z'},
    {...subscription,rate_plan:{...plan,scope:undefined}},
    {...subscription,rate_plan:{...plan,is_contract:undefined}}
  ]) assert.deepEqual(await read(result),{state:'unverified'})
  for(const result of [{...subscription,id:'OTHER'}, {...subscription,id:undefined}, null]) {
    await assert.rejects(read(result),{code:'invalid_response'})
  }
})

test('Workers Paid allows calendar-month renewals through short months and rejects time drift',async()=>{
  const lookup = (start:string,end:string) => read({...subscription,current_period_start:start,current_period_end:end},
    new Date(Date.parse(start) + 86_400_000).toISOString());
  assert.equal((await lookup('2028-01-31T07:30:00Z','2028-02-29T07:30:00Z')).state,'confirmed');
  assert.equal((await lookup('2027-02-28T07:30:00Z','2027-03-31T07:30:00Z')).state,'confirmed');
  assert.equal((await lookup('2026-12-04T11:30:00Z','2027-01-04T11:00:00Z')).state,'unverified');
})

test('Cloudflare rejects untrusted lookup targets, duplicate response keys, and maintenance deadlines are preserved',async()=>{
  const noFetch:typeof fetch=async()=>assert.fail('unexpected request')
  await assert.rejects(readCloudflareWorkersSubscription(manifest,credentials,'../subscriptions',now,noFetch),
    {code:'invalid_response'})
  const duplicate=JSON.stringify(subscription).replace('"is_contract":false','"is_contract":true,"is_contract":false')
  await assert.rejects(readCloudflareWorkersSubscription(manifest,credentials,id,now,async()=>new Response(
    '{"success":true,"errors":[],"result":'+duplicate+'}',{headers:{'content-type':'application/json'}})),
    {code:'invalid_response'})
  const retry=new Date(Date.now()+120_000).toUTCString()
  await assert.rejects(readCloudflareWorkersSubscription(manifest,credentials,id,now,async()=>new Response(null,
    {status:503,headers:{'retry-after':retry}})),{code:'upstream_error',retryAt:Date.parse(retry)})
})

test('Cloudflare pairs the regular account snapshot with one verified Workers subscription read',async()=>{
  const observedAt='2026-12-04T12:00:00.000Z'
  const start='2026-12-03T00:00:00.000Z'
  const end='2027-01-03T00:00:00.000Z'
  const meter={BillingAccountId:credentials.accountId,ChargeCategory:'Usage',BillingCurrency:'USD',BillingPeriodStart:start,
    ChargePeriodStart:start,ChargePeriodEnd:'2026-12-04T00:00:00.000Z',ServiceName:'Workers Standard requests',
    ConsumedUnit:'requests',ConsumedQuantity:125,SubscriptionId:id,BilledCost:0,ContractedCost:0}
  async function snapshot(mode:'confirmed'|'cancelled'|'throttled'|'no-worker-meter'|'rolled-over',receipt=observedAt){
    const urls:string[]=[]
    let receiptReads=0
    const page=await syncProviderPage('cloudflare',credentials,{kind:'snapshot',observedAt,
      receivedAt:()=>{
        receiptReads++
        assert.equal(urls.at(-1),'/client/v4/accounts/'+credentials.accountId+'/subscriptions/'+id)
        return mode==='rolled-over'?end:receipt
      }},async(input)=>{
        const path=new URL(String(input)).pathname
        urls.push(path)
        if(path.endsWith('/d1/database')) return Response.json({success:true,errors:[],result:[],result_info:{page:1,per_page:100,total_count:0}})
        if(path.endsWith('/r2/metrics')) return new Response(null,{status:403})
        if(path.endsWith('/graphql')) return Response.json({data:{viewer:{accounts:[{accountTag:credentials.accountId}]}}})
        if(path.endsWith('/billable-usage')) return Response.json({success:true,errors:[],result:mode==='no-worker-meter'?
          [{...meter,ServiceName:'R2 Standard Class A Operations'}]:[meter]})
        assert.equal(path,'/client/v4/accounts/'+credentials.accountId+'/subscriptions/'+id)
        if(mode==='throttled') return new Response(null,{status:429,headers:{'retry-after':'90'}})
        return response({...subscription,state:mode==='cancelled'?'Cancelled':'Paid',current_period_start:start,current_period_end:end})
      })
    return {page,urls,receiptReads}
  }
  const {page,urls,receiptReads}=await snapshot('confirmed')
  assert.equal(urls.length,6)
  assert.equal(urls.filter(path=>path.includes('/subscriptions/')).length,1)
  assert.equal(receiptReads,1)
  const limit='cloudflare.workers_standard_included_requests'
  assert.deepEqual(page.observations.filter(point=>point.metricId===limit).map(point=>[point.value,point.periodStart,point.periodEnd,point.resetAt]),
    [['10000000',start,end,end]])
  assert.ok(page.refreshResourceMetrics?.some(scope=>scope.metricIds.includes(limit)))
  assert.ok(page.sources?.some(source=>source.id==='workers-allowance'&&source.status==='available'))
  assert.equal(page.cloudflareWorkersAllowanceCheckedAt,observedAt)
  assert.deepEqual(page.cloudflareWorkersAllowanceForecast,[{
    metricId:'cloudflare.workers_standard_metered_requests',history:[['2026-12-04T00:00:00.000Z','125'],[start,'0']],usdPrices:true
  }])
  const later='2026-12-04T12:05:00.000Z'
  for(const mode of ['throttled','cancelled','rolled-over'] as const){
    const {page:partial,receiptReads}=await snapshot(mode,later)
    assert.ok(!partial.observations.some(point=>point.metricId===limit))
    assert.ok(partial.observations.some(point=>point.metricId==='cloudflare.workers_standard_metered_requests'&&point.value==='125'))
    assert.ok(partial.observations.some(point=>point.kind==='cost'&&point.value==='0'))
    assert.equal(partial.cloudflareWorkersAllowanceForecast,undefined)
    assert.equal(receiptReads,mode==='throttled'?0:1)
    assert.equal(partial.cloudflareWorkersAllowanceCheckedAt,mode==='cancelled'?later:undefined)
    if(mode!=='cancelled') assert.equal(partial.refreshResourceMetrics,undefined)
    else assert.ok(partial.refreshResourceMetrics?.some(scope=>scope.metricIds.includes(limit)))
    if(mode==='throttled') assert.ok(partial.sources?.some(source=>source.id==='workers-allowance'&&source.error==='rate_limited'))
  }
  for(const mode of ['confirmed','cancelled'] as const){
    const {page:reversed}=await snapshot(mode,'2026-12-04T11:59:59.999Z')
    assert.equal(reversed.cloudflareWorkersAllowanceCheckedAt,undefined)
    assert.equal(reversed.cloudflareWorkersAllowanceForecast,undefined)
    assert.equal(reversed.refreshResourceMetrics,undefined)
  }
  const other=await snapshot('no-worker-meter')
  assert.equal(other.urls.length,5)
  assert.equal(other.urls.some(path=>path.includes('/subscriptions/')),false)
  assert.ok(other.page.observations.some(point=>point.metricId==='cloudflare.r2_standard_metered_class_a'))
  assert.equal(other.page.cloudflareWorkersAllowanceForecast,undefined)
  assert.equal(other.page.cloudflareWorkersAllowanceCheckedAt,undefined)
})

const renewalStart='2026-12-01T09:00:00.000Z'
const midnight=(day:number)=>`2026-12-${String(day).padStart(2,'0')}T00:00:00.000Z`
const requests='cloudflare.workers_standard_metered_requests'
const cpuMs='cloudflare.workers_standard_metered_cpu_ms'

function chargePeriod(ChargePeriodStart:string,ChargePeriodEnd:string,ConsumedQuantity:number) {
  return {BillingAccountId:credentials.accountId,ChargeCategory:'Usage',BillingCurrency:'USD',
    BillingPeriodStart:renewalStart,SubscriptionId:id,ServiceName:'Workers Standard',ConsumedUnit:'Requests',
    ChargePeriodStart,ChargePeriodEnd,ConsumedQuantity,PricingQuantity:1,CumulatedPricingQuantity:999,BilledCost:0}
}

test('Cloudflare checks one unambiguous D1 or KV subscription and refreshes only witnessed allowance scopes', async () => {
  const base = chargePeriod(renewalStart,midnight(4),0)
  const d1 = {...base,ServiceName:'D1 - Rows Read',ConsumedUnit:'rows',SubscriptionId:'D1FIXTURE'}
  const kv = {...base,ServiceName:'worker_kv_reads',ConsumedUnit:'keys'}
  const kvWrite = {...kv,ServiceName:'KV Writes',SubscriptionId:'KVFIXTURE'}
  const d1Limit = 'cloudflare.d1_included_rows_read'
  const kvLimit = 'cloudflare.kv_included_keys_read'
  const workerLimit = 'cloudflare.workers_standard_included_requests'
  const workerCpuLimit = 'cloudflare.workers_standard_included_cpu_ms'
  const receipt = '2026-12-04T00:01:00.000Z'
  async function collect(rows:object[], expectedId?:string, state:'Paid'|'Cancelled'|'Denied'='Paid') {
    const calls:string[] = []
    const page = await syncProviderPage('cloudflare',credentials,{kind:'snapshot',observedAt:now,receivedAt:()=>receipt},async input => {
      const path = new URL(String(input)).pathname
      if (path.endsWith('/billable-usage')) return response(rows)
      if (!path.includes('/subscriptions/')) return new Response(null,{status:403})
      calls.push(path)
      return state === 'Denied' ? new Response(null,{status:403}) : response({...subscription,id:expectedId,state})
    })
    assert.deepEqual(calls, expectedId ? ['/client/v4/accounts/' + credentials.accountId + '/subscriptions/' + expectedId] : [])
    return page
  }
  const limits = (page: Awaited<ReturnType<typeof collect>>) => page.observations.filter(point => point.kind === 'limit')
    .map(point => [point.metricId,point.observedAt])
  const refreshed = (page: Awaited<ReturnType<typeof collect>>) => page.refreshResourceMetrics
    ?.find(scope => scope.resourceId === 'account')?.metricIds
  assert.deepEqual(limits(await collect([d1],'D1FIXTURE')),[[d1Limit,receipt]])
  assert.deepEqual(limits(await collect([kv],id)),[[kvLimit,receipt]])
  const ambiguous=await collect([d1,kv])
  assert.deepEqual(limits(ambiguous),[])
  assert.equal(ambiguous.cloudflareWorkersAllowanceForecast,undefined)
  const matched=await collect([d1,base,kv],id)
  assert.deepEqual(limits(matched),[[workerLimit,receipt],[kvLimit,receipt]])
  assert.deepEqual(matched.cloudflareWorkersAllowanceForecast?.map(entry=>entry.metricId),
    [requests,'cloudflare.kv_metered_keys_read'])
  assert.deepEqual(limits(await collect([kv,kvWrite,base],id)),[[workerLimit,receipt]])
  assert.deepEqual(refreshed(await collect([d1,base,kv],id,'Cancelled')),[workerLimit,workerCpuLimit,kvLimit])
  assert.deepEqual(refreshed(await collect([kv,kvWrite,d1],'D1FIXTURE','Cancelled')),[d1Limit])
  assert.equal(refreshed(await collect([d1],'D1FIXTURE','Denied')),undefined)
})

function allowanceSnapshot(rows:readonly object[],observedAt=now,receivedAt?:()=>string,resultInfo?:object|null) {
  return syncProviderPage('cloudflare',credentials,{kind:'snapshot',observedAt,receivedAt},async input=>{
    const path=new URL(String(input)).pathname
    if(path.endsWith('/d1/database')) return Response.json({success:true,errors:[],result:[],result_info:{page:1,per_page:100,total_count:0}})
    if(path.endsWith('/graphql')) return Response.json({data:{viewer:{accounts:[{accountTag:credentials.accountId}]}}})
    if(path.endsWith('/billable-usage')) return Response.json({success:true,errors:[],result:rows,result_info:resultInfo})
    assert.equal(path,'/client/v4/accounts/'+credentials.accountId+'/subscriptions/'+id)
    return response(subscription)
  })
}

test('Cloudflare stamps verified Workers allowance observations at receipt across UTC midnight',async()=>{
  const observedAt='2026-12-04T23:59:00.000Z'
  const receipt='2026-12-05T00:03:00.000Z'
  const day=chargePeriod(midnight(3),midnight(4),400)
  const page=await allowanceSnapshot([
    chargePeriod(renewalStart,midnight(3),125),day,{...day,ConsumedUnit:'Milliseconds'}
  ],observedAt,()=>receipt)
  assert.equal(page.cloudflareWorkersAllowanceCheckedAt,receipt)
  assert.deepEqual(page.observations.filter(point=>point.kind==='limit' || point.periodEnd && point.metricId===requests)
    .map(point=>point.observedAt),[receipt,receipt,receipt])
  assert.equal(page.observations.find(point=>point.metricId===cpuMs)?.observedAt,observedAt)
  assert.deepEqual(page.observations.filter(point=>point.kind==='cost').map(point=>point.observedAt),[observedAt])
  assert.deepEqual(page.costObservations?.map(point=>point.observedAt),[observedAt])
  assert.deepEqual(page.cloudflareWorkersAllowanceForecast,[{
    metricId:requests,history:[[midnight(4),'525'],[midnight(3),'125']],usdPrices:true
  }])
})

test('Cloudflare reports exact cumulative Workers consumption at known UTC midnight boundaries',async()=>{
  const partial=chargePeriod(renewalStart,midnight(2),125)
  const aggregate=chargePeriod(midnight(2),midnight(4),400)
  const page=await allowanceSnapshot([
    aggregate,partial,
    {...aggregate,ChargePeriodStart:midnight(3),ConsumedUnit:'Milliseconds',ConsumedQuantity:1.000000001},
    {...partial,ConsumedUnit:'Milliseconds',ConsumedQuantity:0.000000001},
    {...aggregate,ChargePeriodEnd:midnight(3),ConsumedUnit:'Milliseconds',ConsumedQuantity:1.499999999},
    {...partial,ServiceName:'R2 Standard Class A Operations',ConsumedUnit:'Operations',BillingCurrency:'EUR'}
  ])
  assert.deepEqual(page.cloudflareWorkersAllowanceForecast,[{
    metricId:requests,history:[[midnight(4),'525'],[midnight(2),'125']],usdPrices:true
  },{
    metricId:cpuMs,history:[[midnight(4),'2.500000001'],[midnight(3),'1.5'],[midnight(2),'0.000000001']],usdPrices:true
  }])
  for(const {metricId,history} of page.cloudflareWorkersAllowanceForecast ?? []) {
    assert.equal(history[0]?.[1],page.observations.find(point=>point.metricId===metricId && point.completeness==='complete')?.value)
  }
})

test('Cloudflare keeps only the latest eight Workers allowance history boundaries',async()=>{
  const rows=[chargePeriod(renewalStart,midnight(2),5)]
  for(let day=2;day<=10;day++) rows.push(chargePeriod(midnight(day),midnight(day+1),10))
  const page=await allowanceSnapshot(rows.reverse(),midnight(11))
  assert.deepEqual(page.cloudflareWorkersAllowanceForecast,[{
    metricId:requests,history:[
      [midnight(11),'95'],[midnight(10),'85'],[midnight(9),'75'],[midnight(8),'65'],
      [midnight(7),'55'],[midnight(6),'45'],[midnight(5),'35'],[midnight(4),'25']
    ],usdPrices:true
  }])
})

test('Cloudflare withholds public USD prices for mixed-currency Workers meter rows',async()=>{
  const page=await allowanceSnapshot([
    {...chargePeriod(renewalStart,midnight(2),125),BillingCurrency:'EUR'},chargePeriod(midnight(2),midnight(4),400),
    {...chargePeriod(renewalStart,midnight(4),20),ConsumedUnit:'Milliseconds'}
  ])
  assert.deepEqual(page.cloudflareWorkersAllowanceForecast,[{
    metricId:requests,history:[[midnight(4),'525'],[midnight(2),'125']],usdPrices:false
  },{
    metricId:cpuMs,history:[[midnight(4),'20']],usdPrices:true
  }])
})

test('verified D1 and KV operation histories retain exact cumulative usage and per-meter currency evidence',async()=>{
  const initial=chargePeriod(renewalStart,midnight(2),0)
  const latest=chargePeriod(midnight(2),midnight(4),0)
  const operations=[
    ['d1_rows_read','rows','d1_metered_rows_read',Number.MAX_SAFE_INTEGER,2,'9007199254740993'],
    ['d1_rows_written','rows','d1_metered_rows_written',7,0,'7'],
    ['worker_kv_reads','keys','kv_metered_keys_read',5,3,'8'],
    ['worker_kv_writes','keys','kv_metered_keys_written',0,0,'0'],
    ['worker_kv_deletes','keys','kv_metered_keys_deleted',1,2,'3'],
    ['worker_kv_lists','requests','kv_metered_list_requests',2,3,'5']
  ] as const
  const rows=operations.flatMap(([ServiceName,ConsumedUnit,,first,second])=>[
    {...latest,ServiceName,ConsumedUnit,ConsumedQuantity:second},
    {...initial,ServiceName,ConsumedUnit,ConsumedQuantity:first,BillingCurrency:ServiceName==='worker_kv_reads'?'EUR':'USD'}
  ])
  const storage=['d1_storage','worker_kv_storage'].map(ServiceName=>({
    ...chargePeriod(renewalStart,midnight(4),1.25),ServiceName,ConsumedUnit:'GB-month'
  }))
  const page=await allowanceSnapshot([...rows,...storage])
  assert.deepEqual(new Set(page.cloudflareWorkersAllowanceForecast),new Set(operations.map(([name,,key,first,,used])=>({
    metricId:'cloudflare.'+key,history:[[midnight(4),used],[midnight(2),String(first)]],usdPrices:name!=='worker_kv_reads'
  }))))
})

test('a fractional count, coverage gap or conflicting D1 charge withholds its history while verified KV usage survives',async()=>{
  const d1={...chargePeriod(renewalStart,midnight(2),7),ServiceName:'d1_rows_written',ConsumedUnit:'rows'}
  const later={...d1,ChargePeriodStart:midnight(2),ChargePeriodEnd:midnight(4)}
  const kv={...chargePeriod(renewalStart,midnight(4),0),ServiceName:'worker_kv_reads',ConsumedUnit:'keys'}
  const expected=[{metricId:'cloudflare.kv_metered_keys_read',history:[[midnight(4),'0']],usdPrices:true}]
  for(const invalid of [
    {...later,ConsumedQuantity:1.5},{...later,ConsumedUnit:'requests'},{...later,ChargePeriodStart:midnight(3)},
    {...later,ChargePeriodStart:renewalStart},{...later,ZoneId:'other-zone'},{...later,ChargeClass:'Correction'}
  ]) {
    const page=await allowanceSnapshot([d1,invalid,kv])
    assert.deepEqual(page.cloudflareWorkersAllowanceForecast,expected)
  }
})

test('a paginated billing envelope cannot verify a D1 allowance from an apparently complete first page',async()=>{
  const rows=[{...chargePeriod(renewalStart,midnight(4),7),ServiceName:'d1_rows_read',ConsumedUnit:'rows'}]
  const page=await allowanceSnapshot(rows,now,undefined,{page:1,total_pages:2})
  assert.deepEqual(page.sources?.find(source=>source.id==='billing'),{id:'billing',status:'unavailable',error:'invalid_response'})
  assert.equal(page.cloudflareWorkersAllowanceForecast,undefined)
  assert.equal(page.cloudflareWorkersAllowanceCheckedAt,undefined)
  assert.ok(!page.observations.some(point=>point.metricId==='cloudflare.d1_included_rows_read'))
  const unpaginated=await allowanceSnapshot(rows,now,undefined,null)
  assert.deepEqual(unpaginated.cloudflareWorkersAllowanceForecast,[{
    metricId:'cloudflare.d1_metered_rows_read',history:[[midnight(4),'7']],usdPrices:true
  }])
})
