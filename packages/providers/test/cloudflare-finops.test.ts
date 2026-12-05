import assert from 'node:assert/strict'
import {test} from 'node:test'
import {parseLosslessJson, timeoutMs} from '../../plugin-sdk/src/index.ts'
import {collectProviderPage,findProvider} from '../src/index.ts'
import {collectCloudflareHistorical,collectCloudflareHistoricalBilling,collectCloudflareHistoricalBillingPage} from '../cloudflare/adapter.ts'
import {cloudflareBillableUsage,cloudflareHistoricalBillableUsage} from '../cloudflare/billing.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
import {mapProviderQuotaWindows} from '../src/quota-mapping.ts'

const accountId = 'a'.repeat(32)
const credentials = {accountId, apiKey:'fixture'}
const asOf = '2026-11-30T10:00:00.000Z'
const periodStart = '2026-11-29T00:00:00.000Z'
const periodEnd = '2026-11-30T00:00:00.000Z'
const billingStart = '2026-11-10T00:00:00.000Z'
const denied = () => new Response(null, {status:403})
const billingRow = {
  BillingAccountId:accountId, BillingCurrency:'USD', BillingPeriodStart:billingStart, ChargeCategory:'Usage',
  ChargePeriodStart:periodStart, ChargePeriodEnd:periodEnd, BilledCost:0.1, CumulatedContractedCost:42
}
const billing = (result: object[]) => Response.json({success:true, errors:[], result})
const usageSubscription = (id:string, start=billingStart, end?:string) => ({
  id,start_timestamp:start,end_timestamp:end,billing_cycle_anchor_timestamp:billingStart
})
const usageInfo = (subscriptions = [usageSubscription('worker-subscription-fixture')], covered = true) =>
  Response.json({success:true,errors:[],result:{covered,subscriptions}})
const isUsageInfo = (input:RequestInfo | URL) => String(input).endsWith('/billable-usage/info')
const withUsageInfo = (read:typeof fetch):typeof fetch => async(input,init) =>
  isUsageInfo(input) ? usageInfo() : read(input,init)
const historicalBilling = (rows:object[]) => withUsageInfo(async()=>billing(rows))

test('Cloudflare withholds indistinguishable billed lines in both dated and current reports', () => {
  const duplicated = {...billingRow,ServiceFamilyName:'R2',ServiceName:'R2 Standard Class A Operations',
    SubscriptionId:'fixture-r2',ConsumedUnit:'Operations',ConsumedQuantity:15,BilledCost:1.125,ListCost:2};
  const independentProduct = {...billingRow,ServiceName:'Workers',BilledCost:0};
  const independentCurrency = {...independentProduct,BillingCurrency:'EUR',BilledCost:2.5};
  const repeated = {...duplicated,ChargePeriodStart:'2026-11-29T09:00:00+09:00',
    ChargePeriodEnd:'2026-11-30T00:00:00.000Z',CumulatedContractedCost:90};
  const value = parseLosslessJson(JSON.stringify({success:true,errors:[],result:[duplicated,repeated,independentProduct,independentCurrency]}));
  const ctx = {manifest:findProvider('cloudflare')!,asOf,resourceId:'account'};
  const historical = cloudflareHistoricalBillableUsage(value,accountId,ctx,{ids:new Set(['fixture-r2']),wholeDay:true});
  assert.deepEqual(historical.observations.filter(row=>row.kind==='cost').map(row=>[
    row.metricId,row.currency,row.value,row.completeness,row.costEvidence?.productBilledCostComplete
  ]),[
    ['cloudflare.daily_workers_billed_usage_cost','USD','0','partial',true],
    ['cloudflare.daily_workers_billed_usage_cost','EUR','2.5','complete',undefined]
  ]);
  assert.deepEqual(historical.cloudflareBillingOmissions,{billingAccountId:accountId,charges:[{
    metricId:'cloudflare.daily_r2_billed_usage_cost',currency:'USD',billingPeriodStart:billingStart,chargePeriodStart:periodStart
  }]});
  const current = cloudflareBillableUsage(value,accountId,ctx);
  assert.deepEqual(current.observations.filter(row=>row.kind==='cost').map(row=>[
    row.metricId,row.currency,row.value,row.completeness
  ]),[
    ['cloudflare.workers_billed_usage_cost','USD','0','partial'],
    ['cloudflare.workers_billed_usage_cost','EUR','2.5','unknown']
  ]);
  assert.ok(!current.daily.some(row=>row.currency==='USD'));
  assert.deepEqual(current.cloudflareBillingOmissions,{billingAccountId:accountId,charges:[{
    metricId:'cloudflare.r2_billed_usage_cost',currency:'USD',billingPeriodStart:billingStart
  },{metricId:'cloudflare.daily_r2_billed_usage_cost',currency:'USD',billingPeriodStart:billingStart,chargePeriodStart:periodStart}]});
});

test('Cloudflare preserves genuinely separate billed lines for the same service and period', () => {
  const row = {...billingRow,ServiceFamilyName:'Workers',ServiceName:'Workers Standard',SubscriptionId:'fixture-workers',BilledCost:1.125};
  const result = [{...row,ZoneId:'b'.repeat(32)}, {...row,ZoneId:'c'.repeat(32)}, {...row,SubscriptionId:'other-workers'},
    {...row,SubscriptionId:'other-workers',BilledCost:-1.125,ChargeClass:'Correction'}];
  const value = parseLosslessJson(JSON.stringify({success:true,errors:[],result}));
  const page = cloudflareHistoricalBillableUsage(value,accountId,{manifest:findProvider('cloudflare')!,asOf,resourceId:'account'},
    {ids:new Set(['fixture-workers','other-workers']),wholeDay:true});
  assert.equal(page.cloudflareBillingOmissions,undefined);
  assert.deepEqual(page.observations.filter(point=>point.kind==='cost').map(point=>[
    point.value,point.completeness,point.costEvidence?.adjustment
  ]),[['2.25','complete',true]]);
});

test('Cloudflare passes ambiguous aggregate scopes through manual history and refreshes both aggregate resources', async () => {
  const fetcher = withUsageInfo(async input => String(input).includes('/billable-usage') ? billing([billingRow,billingRow]) : denied());
  const manual = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,fetcher);
  assert.deepEqual(manual.cloudflareBillingOmissions,{billingAccountId:accountId,charges:[{
    metricId:'cloudflare.daily_billed_usage_cost',currency:'USD',billingPeriodStart:billingStart,chargePeriodStart:periodStart
  }]});
  const current = await collectProviderPage('cloudflare',credentials,asOf,undefined,fetcher);
  for (const resourceId of ['account','account/billing-period/' + billingStart]) assert.ok(current.refreshResourceMetrics?.some(row=>
    row.resourceId===resourceId && row.metricIds.includes('cloudflare.current_period_billed_usage_cost')));
});
const data = (extra = {}) => ({viewer:{accounts:[{
  accountTag:accountId,
  workers:[{sum:{requests:400,cpuTimeUs:2012,errors:0,subrequests:510}, avg:{sampleInterval:2}}],
  d1:[{sum:{rowsRead:3000,rowsWritten:0,readQueries:7,writeQueries:0}, avg:{sampleInterval:1}}],
  r2:[{sum:{requests:250}}],
  kv:[{dimensions:{actionType:'read'},sum:{requests:15}}],
  ...extra
}]}})

test('Cloudflare collects optional R2 account storage and the closed UTC bandwidth day independently of billing', async () => {
  const receipt = '2026-11-30T10:00:02.000Z'
  const paths: string[] = []
  const storage = {success:true,errors:[],result:{
    standard:{published:{payloadSize:1024,metadataSize:0,objects:3}},
    infrequentAccess:{uploaded:{payloadSize:2048}}
  }}
  const transfer = {sum:{bytesUpload:204800,bytesDownload:0},max:{bandwidthLimitBitsPerSecond:1000000000001}}
  const read = (storageResponse:() => Response, bandwidthResponse:() => Response) => (input:RequestInfo | URL,init?:RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/r2/metrics')) {
      paths.push('storage')
      assert.equal(url.pathname,'/client/v4/accounts/' + accountId + '/r2/metrics')
      assert.equal(url.search,'')
      assert.equal(init?.method,'GET')
      assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
      return storageResponse()
    }
    if (url.pathname === '/client/v4/graphql') {
      const body = JSON.parse(init?.body as string)
      paths.push(body.operationName)
      if (body.operationName === 'R2Bandwidth') return bandwidthResponse()
      return Response.json({data:data()})
    }
    paths.push(url.pathname.endsWith('/billable-usage') ? 'billing' : 'inventory')
    if (url.pathname.endsWith('/billable-usage')) return billing([billingRow])
    return Response.json({success:true,errors:[],result:[],result_info:{page:1,per_page:100,total_count:0}})
  }
  const snapshot = (fetcher:ReturnType<typeof read>) => collectProviderPage('cloudflare',credentials,asOf,undefined,async (...args)=>fetcher(...args),()=>receipt)
  const bandwidthResponse = () => Response.json({data:data({bandwidth:[transfer]})})
  const page = await snapshot(read(()=>Response.json(storage),bandwidthResponse))
  assert.deepEqual(paths.toSorted(),['AccountUsage','R2Bandwidth','billing','inventory','storage'].sort())
  assert.deepEqual(page.sources?.filter(source=>source.id.startsWith('r2-')),[
    {id:'r2-storage',status:'available'}, {id:'r2-bandwidth',status:'available'}
  ])
  assert.equal(page.error,undefined)
  const measurements = page.observations.filter(point=>/^cloudflare\.r2_(storage|bandwidth)_/.test(point.metricId))
  const lookup = Object.fromEntries(measurements.map(point=>[point.metricId,point.value]))
  assert.deepEqual(lookup,{
    'cloudflare.r2_storage_standard_published_payload_bytes':'1024',
    'cloudflare.r2_storage_standard_published_metadata_bytes':'0',
    'cloudflare.r2_storage_standard_published_objects':'3',
    'cloudflare.r2_storage_infrequent_access_uploaded_payload_bytes':'2048',
    'cloudflare.r2_bandwidth_analytics_upload_bytes':'204800',
    'cloudflare.r2_bandwidth_analytics_download_bytes':'0',
    'cloudflare.r2_bandwidth_analytics_limit_bytes_per_second':'125000000000.125'
  })
  assert.ok(measurements.every(point=>point.coverage === 'account' && point.resourceId === 'account' && point.kind !== 'cost' && point.kind !== 'limit'))
  assert.ok(measurements.filter(point=>point.metricId.startsWith('cloudflare.r2_storage_')).every(point=>
    point.kind === 'gauge' && point.observedAt === receipt && point.periodStart === undefined && point.periodEnd === undefined))
  assert.ok(measurements.filter(point=>point.metricId.startsWith('cloudflare.r2_bandwidth_')).every(point=>
    point.periodStart === periodStart && point.periodEnd === periodEnd && point.reportedDate === '2026-11-29' && point.completeness === 'partial'))
  const unavailable = await snapshot(read(denied,()=>new Response(null,{status:429,headers:{'retry-after':'90'}})))
  assert.equal(unavailable.error,undefined)
  assert.equal(unavailable.retryAt,undefined)
  assert.deepEqual(unavailable.sources?.find(source=>source.id==='r2-storage'),
    {id:'r2-storage',status:'unavailable',error:'unauthorized'})
  const throttledBandwidth = unavailable.sources?.find(source=>source.id==='r2-bandwidth')
  assert.equal(throttledBandwidth?.status,'unavailable')
  assert.equal(throttledBandwidth?.error,'rate_limited')
  assert.ok(throttledBandwidth?.retryAt)
  assert.ok(unavailable.observations.some(point=>point.metricId === 'cloudflare.current_period_billed_usage_cost' && point.value === '0.1'))
  assert.ok(unavailable.observations.some(point=>point.metricId === 'cloudflare.r2_analytics_operations' && point.value === '250'))
  paths.length = 0
  const cooldown = await collectProviderPage('cloudflare',credentials,asOf,undefined,async (...args)=>
    read(()=>Response.json(storage),bandwidthResponse)(...args),()=>receipt,undefined,{'r2-bandwidth':throttledBandwidth!.retryAt!})
  assert.deepEqual(paths.sort(),['AccountUsage','billing','inventory','storage'])
  assert.deepEqual(cooldown.sources?.find(source=>source.id==='r2-bandwidth'),throttledBandwidth)
  for (const response of [()=>Response.json(storage,{status:206}),()=>new Response(
    '{"success":true,"errors":[],"result":{"standard":{"published":{"objects":0,"objects":9}}}}')]) {
    const rejected = await snapshot(read(response,bandwidthResponse))
    assert.deepEqual(rejected.sources?.find(source=>source.id==='r2-storage'),
      {id:'r2-storage',status:'unavailable',error:'invalid_response'})
    assert.ok(rejected.observations.every(point=>!point.metricId.startsWith('cloudflare.r2_storage_')))
    assert.ok(rejected.observations.some(point=>point.metricId === 'cloudflare.r2_bandwidth_analytics_upload_bytes'))
  }
})

test('Cloudflare collects account-wide analytics and rated usage even when D1 inventory is denied', async () => {
  const paths: string[] = []
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.cloudflare.com')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
    paths.push(url.pathname)
    if (url.pathname.endsWith('/d1/database') || url.pathname.endsWith('/r2/metrics')) return denied()
    if (url.pathname.endsWith('/billable-usage')) {
      assert.equal(init?.method,'GET')
      assert.equal(url.search,'')
      return billing([billingRow,{...billingRow,BilledCost:0.2}])
    }
    assert.equal(url.pathname,'/client/v4/graphql')
    assert.equal(init?.method,'POST')
    const body = JSON.parse(init?.body as string)
    if (body.operationName === 'R2Bandwidth') return Response.json({data:data({bandwidth:[]})})
    assert.equal(body.operationName,'AccountUsage')
    assert.deepEqual(body.variables,{accountId, dayFrom:'2026-11-29', dayTo:'2026-11-30', timeFrom:periodStart, timeTo:periodEnd})
    assert.doesNotMatch(body.query,/scriptName|bucketName|databaseId|namespaceId/)
    assert.match(body.query,/sum\s*\{[^}]*subrequests[^}]*\}/)
    assert.match(body.query,/sum\s*\{[^}]*readQueries[^}]*writeQueries[^}]*\}/)
    return Response.json({data:data()})
  })
  assert.deepEqual(paths.sort(),[
    `/client/v4/accounts/${accountId}/billable-usage`, `/client/v4/accounts/${accountId}/d1/database`,
    `/client/v4/accounts/${accountId}/r2/metrics`, '/client/v4/graphql', '/client/v4/graphql'
  ])
  assert.equal(page.error,'unauthorized')
  assert.equal(page.resources,undefined)
  assert.deepEqual(page.sources,[
    {id:'inventory',status:'unavailable',error:'unauthorized'},
    {id:'analytics',status:'available'},
    {id:'billing',status:'available'},
    {id:'r2-storage',status:'unavailable',error:'unauthorized'},
    {id:'r2-bandwidth',status:'no_data'}
  ])
  assert.deepEqual(Object.fromEntries(page.observations.map(row => [
    row.metricId, [row.value,row.quality,row.completeness,row.periodStart,row.periodEnd,row.unit,row.currency]
  ])), {
    'cloudflare.workers_analytics_requests':['400','estimated','unknown',periodStart,periodEnd,'requests',undefined],
    'cloudflare.workers_analytics_cpu_ms':['2.012','estimated','unknown',periodStart,periodEnd,'ms',undefined],
    'cloudflare.workers_analytics_errors':['0','estimated','unknown',periodStart,periodEnd,'count',undefined],
    'cloudflare.workers_analytics_subrequests':['510','estimated','unknown',periodStart,periodEnd,'requests',undefined],
    'cloudflare.d1_analytics_rows_read':['3000','actual','unknown',periodStart,periodEnd,'rows',undefined],
    'cloudflare.d1_analytics_rows_written':['0','actual','unknown',periodStart,periodEnd,'rows',undefined],
    'cloudflare.d1_analytics_read_queries':['7','actual','unknown',periodStart,periodEnd,'count',undefined],
    'cloudflare.d1_analytics_write_queries':['0','actual','unknown',periodStart,periodEnd,'count',undefined],
    'cloudflare.r2_analytics_operations':['250','estimated','unknown',periodStart,periodEnd,'requests',undefined],
    'cloudflare.kv_analytics_reads':['15','estimated','unknown',periodStart,periodEnd,'requests',undefined],
    'cloudflare.current_period_billed_usage_cost':['0.3','actual','unknown',billingStart,undefined,'money','USD']
  })
  assert.ok(page.observations.every(row => row.resourceId === 'account' && row.coverage === 'account'))
})

test('Cloudflare distinguishes a successful empty billing report from unavailable analytics', async () => {
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing([]) : denied())
  assert.deepEqual(page.sources,[
    {id:'inventory',status:'unavailable',error:'unauthorized'},
    {id:'analytics',status:'unavailable',error:'unauthorized'},
    {id:'billing',status:'no_data'},
    {id:'r2-storage',status:'unavailable',error:'unauthorized'},
    {id:'r2-bandwidth',status:'unavailable',error:'unauthorized'}
  ])
  assert.deepEqual(page.observations,[])
})

test('Cloudflare preserves sums without sampling metadata as estimates',async () => {
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
    if (!String(input).endsWith('/graphql')) return denied()
    return Response.json({data:data({
      workers:[{sum:{requests:0,cpuTimeUs:30},avg:{}}],
      d1:[{sum:{rowsRead:8,rowsWritten:0},avg:{sampleInterval:null}}]
    })})
  })
  assert.deepEqual(page.observations.filter(row => /workers_analytics_requests|d1_analytics_rows_read/.test(row.metricId))
    .map(row=>[row.metricId,row.value,row.quality]),[
    ['cloudflare.workers_analytics_requests','0','estimated'],['cloudflare.d1_analytics_rows_read','8','estimated']
  ])
})

test('Cloudflare maps each complete billed, contracted, effective and list cost axis',async () => {
  const collect = (rows:object[]) => collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing(rows) : denied())
  const first = {...billingRow,BilledCost:0.1,ContractedCost:0.5,EffectiveCost:0,ListCost:0.7}
  const second = {...billingRow,BilledCost:0.2,ContractedCost:0.6,EffectiveCost:0,ListCost:0.8}
  const page = await collect([first,second])
  const [record] = await mapCostRecords('cloudflare','fixture',[...page.observations])
  assert.deepEqual([record?.billedCost,record?.contractedCost,record?.effectiveCost,record?.listCost],['0.3','1.1','0','1.5'])
  const incomplete = await collect([first,{...second,BilledCost:null,EffectiveCost:null}])
  const [reported] = await mapCostRecords('cloudflare','fixture',incomplete.observations)
  assert.deepEqual([reported?.billedCost,reported?.reportedCost,reported?.contractedCost,reported?.effectiveCost,reported?.listCost],
    [null,'1.1','1.1',null,'1.5'])
  const noAxis = await collect([{...first,ContractedCost:null},{...second,BilledCost:null}])
  assert.deepEqual(noAxis.observations,[])
  assert.equal(noAxis.sources?.find(source=>source.id==='billing')?.error,'invalid_response')
})

test('Cloudflare historical usage reads only the selected past day without inventory or current charges', async () => {
  const selectedEnd = '2026-11-23T00:00:00.000Z'
  const reads:string[] = []
  const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,selectedEnd,async (url,init) => {
    if (isUsageInfo(url)) { reads.push('billing-info'); return usageInfo() }
    if (String(url).includes('/billable-usage?')) { reads.push('billing'); return denied() }
    assert.equal(String(url),'https://api.cloudflare.com/client/v4/graphql')
    const {operationName,variables} = JSON.parse(init?.body as string)
    reads.push(operationName)
    if (operationName === 'R2Bandwidth') {
      assert.deepEqual(variables,{accountId,timeFrom:'2026-11-22T00:00:00.000Z',timeTo:selectedEnd})
      return Response.json({data:data({bandwidth:[{sum:{bytesDownload:102400}}]})})
    }
    assert.equal(operationName,'AccountUsage')
    assert.equal(variables.dayFrom,'2026-11-22')
    assert.equal(variables.dayTo,'2026-11-23')
    return Response.json({data:data()})
  })
  assert.deepEqual(reads.sort(),['AccountUsage','R2Bandwidth','billing','billing-info'])
  assert.ok(page.observations.some(row=>row.metricId === 'cloudflare.r2_bandwidth_analytics_download_bytes' &&
    row.value === '102400' && row.reportedDate === '2026-11-22'))
  assert.ok(page.observations.length > 0)
  assert.ok(page.observations.every(row => row.periodStart === '2026-11-22T00:00:00.000Z' && row.periodEnd === selectedEnd && row.kind !== 'cost'))
})

test('Cloudflare historical billing reads an anchor window and only imports matching full UTC day charges', async () => {
  const selectedEnd = '2026-11-23T00:00:00.000Z'
  const selectedStart = '2026-11-22T00:00:00.000Z'
  const row = {...billingRow,ServiceName:'R2 Storage',ServiceFamilyName:'R2',ChargePeriodStart:selectedStart,ChargePeriodEnd:selectedEnd}
  const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,selectedEnd,async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/graphql')) return denied()
    if (isUsageInfo(input)) return usageInfo()
    assert.ok(url.pathname.endsWith('/billable-usage'))
    assert.equal(url.searchParams.get('from'),'2026-10-22')
    assert.equal(url.searchParams.get('to'),'2026-11-23')
    return billing([
      {...row,BilledCost:0.05},
      {...row,BilledCost:0.1,BillingPeriodStart:'2026-11-04T00:00:00Z'},
      {...row,BilledCost:40,ChargePeriodEnd:periodEnd},
      {...row,BilledCost:20,ChargePeriodStart:'2026-11-21T00:00:00.000Z'},
      {...row,BilledCost:5,ChargePeriodEnd:null}
    ])
  })
  assert.equal(page.error,'unauthorized')
  assert.deepEqual(page.observations.map(point => [point.metricId,point.value,point.currency,point.periodStart,point.periodEnd,point.completeness]),[
    ['cloudflare.daily_r2_billed_usage_cost','0.15','USD',selectedStart,selectedEnd,'partial']
  ])
})

test('Cloudflare billing-only history makes two authenticated reads for just the selected day', async () => {
  const manifest = findProvider('cloudflare')!
  const calls: string[] = []
  const points = await collectCloudflareHistoricalBilling(manifest,{...credentials,databaseId:'legacy'},periodEnd,async (input,init) => {
    calls.push(String(input))
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
    if (isUsageInfo(input)) return usageInfo()
    return billing([
      {...billingRow,ServiceName:'Workers',BilledCost:'2.000000000000000001'},
      {...billingRow,ServiceName:'Workers',BilledCost:'99',ChargePeriodStart:'2026-11-28T00:00:00.000Z',ChargePeriodEnd:periodStart}
    ])
  })
  assert.deepEqual(calls,[
    'https://api.cloudflare.com/client/v4/accounts/'+accountId+'/billable-usage/info',
    'https://api.cloudflare.com/client/v4/accounts/'+accountId+'/billable-usage?from=2026-10-29&to=2026-11-30'
  ])
  assert.deepEqual(points.map(point => [point.metricId,point.periodStart,point.periodEnd,point.value,point.completeness,point.costEvidence?.adjustment]),[
    ['cloudflare.daily_workers_billed_usage_cost',periodStart,periodEnd,'2.000000000000000001','complete',false]
  ])
  await assert.rejects(collectCloudflareHistoricalBilling(manifest,credentials,asOf,async ()=>assert.fail()),
    {code:'invalid_timestamp'})
  await assert.rejects(collectCloudflareHistoricalBilling(manifest,{...credentials,accountId:'bad'},periodEnd,async ()=>assert.fail()),
    {code:'invalid_credentials'})
})

test('Cloudflare preserves adjustment provenance for exact products with different billing anchors',async()=>{
  const points = await collectCloudflareHistoricalBilling(findProvider('cloudflare')!,credentials,periodEnd,historicalBilling([
    {...billingRow,ServiceName:'Workers',BilledCost:'2.000000000000000001'},
    {...billingRow,ServiceName:'R2',BillingPeriodStart:'2026-11-12T00:00:00Z',BilledCost:'5',ChargeClass:'Correction'}
  ]))
  assert.deepEqual(points.map(point=>[point.metricId,point.completeness,point.costEvidence?.adjustment,
    point.costEvidence?.productBilledCostComplete]),[
    ['cloudflare.daily_workers_billed_usage_cost','partial',false,true],
    ['cloudflare.daily_r2_billed_usage_cost','partial',true,true]
  ])
})

test('Cloudflare attributes signed exact daily billed amounts to stable zone IDs within each product', async () => {
  const alpha = '1'.repeat(32)
  const beta = 'b'.repeat(32)
  const invalidName = 'd'.repeat(32)
  const workers = {...billingRow,ServiceName:'Workers'}
  const rows = [
    {...workers,BilledCost:'4',ZoneId:beta.toUpperCase(),ZoneName:'old.example'},
    {...workers,BilledCost:'-2.000000000000000001',ZoneId:beta,ZoneName:'beta.example'},
    {...workers,BilledCost:'0',ZoneId:alpha,ZoneName:'alpha.example'},
    {...workers,BilledCost:'0.000000000000000001',ZoneId:invalidName,ZoneName:'unsafe\u202E.example'},
    {...workers,BilledCost:'1',ZoneId:invalidName,ZoneName:'a'.repeat(254)},
    {...workers,BilledCost:'-1',ZoneId:invalidName,ZoneName:'\runsafe.example'},
    {...workers,BilledCost:'-0.125',ZoneId:'not-a-zone-tag',ZoneName:'looks-valid.example'},
    {...billingRow,ServiceName:'R2',BilledCost:'3',ZoneId:beta,ZoneName:'bucket.example'},
    {...billingRow,ServiceName:'R2',BilledCost:'9',ZoneId:alpha,ChargePeriodEnd:periodStart,
      ChargePeriodStart:'2026-11-28T00:00:00.000Z'}
  ]
  const collect = (result:object[]) => collectCloudflareHistoricalBilling(findProvider('cloudflare')!,credentials,periodEnd,
    historicalBilling(result))
  const points = await collect(rows)
  assert.deepEqual(points.map(point => [point.metricId,point.value,point.costEvidence?.cloudflareZoneBilledCost]),[
    ['cloudflare.daily_workers_billed_usage_cost','1.875',{
      zones:[
        {id:alpha,name:'alpha.example',amount:'0'},
        {id:beta,name:'beta.example',amount:'1.999999999999999999'},
        {id:invalidName,name:invalidName,amount:'0.000000000000000001'}
      ],
      unattributed:'-0.125'
    }],
    ['cloudflare.daily_r2_billed_usage_cost','3',{
      zones:[{id:beta,name:'bucket.example',amount:'3'}],unattributed:'0'
    }]
  ])
  const reversed = await collect(rows.toReversed())
  assert.deepEqual(reversed.find(point=>point.metricId === 'cloudflare.daily_workers_billed_usage_cost')
    ?.costEvidence?.cloudflareZoneBilledCost,points[0]?.costEvidence?.cloudflareZoneBilledCost)
})

test('Cloudflare proves absent zone assignments only for complete historical account currencies', async () => {
  const rows = [
    {...billingRow,ServiceName:'Workers',BilledCost:'0'},
    {...billingRow,ServiceName:'R2',BilledCost:'-1'},
    {...billingRow,BillingCurrency:'EUR',ServiceName:'Workers',BilledCost:'6',ZoneId:'b'.repeat(32)},
    {...billingRow,BillingCurrency:'EUR',ServiceName:'R2',BilledCost:null,ContractedCost:'2',ZoneId:'c'.repeat(32)}
  ]
  const points = await collectCloudflareHistoricalBilling(findProvider('cloudflare')!,credentials,periodEnd,
    historicalBilling(rows))
  assert.deepEqual(points.map(point=>[point.completeness,point.value,point.costEvidence?.cloudflareZoneBilledCost]),[
    ['complete','0',{zones:[],unattributed:'0'}], ['complete','-1',{zones:[],unattributed:'-1'}],
    ['partial','6',undefined], ['partial','2',undefined]
  ])
  const snapshot = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing(rows) : denied())
  assert.ok(snapshot.costObservations?.length)
  assert.ok([...snapshot.observations,...snapshot.costObservations].every(point=>
    point.costEvidence?.cloudflareZoneBilledCost === undefined))
})

test('Cloudflare keeps complete billed totals if optional zone evidence exceeds its bounds', async () => {
  const workers = {...billingRow,ServiceName:'Workers',BilledCost:'1',ZoneId:'b'.repeat(32)}
  const r2 = {...billingRow,ServiceName:'R2',BilledCost:'1'}
  const maximumLengthName = '𠀀'.repeat(253)
  const rowOverflow = Array.from({length:513},(_,index)=>({...workers,ChargeDescription:'Distinct metered line ' + index}))
  const byteOverflow = Array.from({length:24},(_,index)=>({
    ...r2,ZoneId:index.toString(16).padStart(32,'0'),ZoneName:'界'.repeat(253)
  }))
  const points = await collectCloudflareHistoricalBilling(findProvider('cloudflare')!,credentials,periodEnd,
    historicalBilling([...rowOverflow,...byteOverflow,{...workers,BillingCurrency:'JPY',ZoneName:maximumLengthName}]))
  assert.deepEqual(points.map(point=>[point.currency,point.completeness,point.value,point.costEvidence?.cloudflareZoneBilledCost]),[
    ['USD','complete','513',undefined], ['USD','complete','24',undefined],
    ['JPY','complete','1',{zones:[{id:workers.ZoneId,name:maximumLengthName,amount:'1'}],unattributed:'0'}]
  ])
})

test('Cloudflare preserves compact zone evidence up to the supported distinct-zone count', async () => {
  const rows = Array.from({length:257},(_,index)=>({
    ...billingRow,BilledCost:'1',ZoneId:index.toString(16).padStart(32,'0'),ZoneName:'short.example'
  }))
  const points = await collectCloudflareHistoricalBilling(findProvider('cloudflare')!,credentials,periodEnd,
    historicalBilling([...rows,...rows.slice(0,-1).map(row=>({...row,BillingCurrency:'JPY'}))]))
  assert.deepEqual(points.map(point=>[point.currency,point.completeness,point.value,point.costEvidence?.cloudflareZoneBilledCost?.zones.length]),[
    ['USD','complete','257',undefined], ['JPY','complete','256',256]
  ])
})

test('Cloudflare withholds overlapping days at the narrowest provable product scope',async()=>{
  const workers = {...billingRow,ServiceName:'Workers',BilledCost:'5'}
  const r2 = {...billingRow,ServiceName:'R2',BilledCost:'2'}
  const overlap = {...r2,ChargePeriodStart:'2026-11-28T00:00:00Z'}
  const collect = (row:typeof overlap) => collectCloudflareHistoricalBilling(findProvider('cloudflare')!,credentials,periodEnd,
    historicalBilling([workers,r2,row]))
  const points = await collect(overlap)
  assert.deepEqual(points.map(point=>[point.metricId,point.completeness,point.costEvidence?.productBilledCostComplete]),[
    ['cloudflare.daily_workers_billed_usage_cost','partial',true],['cloudflare.daily_r2_billed_usage_cost','partial',undefined]
  ])
  const unknown = await collect({...overlap,ServiceName:'Other service',ServiceFamilyName:'Other product'})
  assert.ok(unknown.every(point=>point.costEvidence?.productBilledCostComplete === undefined))
})

test('Cloudflare preserves every completed UTC charge day returned by its regular billing read', async () => {
  const earlierStart = '2026-11-15T00:00:00.000Z'
  const earlierEnd = '2026-11-16T00:00:00.000Z'
  const r2 = {...billingRow,ServiceName:'R2 Storage',ServiceFamilyName:'R2'}
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
    if (!String(input).endsWith('/billable-usage')) return denied()
    return billing([
      r2,{...r2,BillingPeriodStart:'2026-10-10T00:00:00Z',ChargePeriodStart:earlierStart,ChargePeriodEnd:earlierEnd,BilledCost:0.2},
      {...r2,ChargePeriodStart:earlierStart,ChargePeriodEnd:periodEnd,BilledCost:100},
      {...r2,ChargePeriodStart:'2026-11-29T00:00:00.000001Z',BilledCost:7},
      {...r2,ChargePeriodStart:periodEnd,ChargePeriodEnd:'2026-12-01T00:00:00.000Z',BilledCost:9}
    ])
  })
  assert.deepEqual(page.costObservations?.map(row => [row.metricId,row.periodStart,row.periodEnd,row.value]),[
    ['cloudflare.daily_r2_billed_usage_cost',earlierStart,earlierEnd,'0.2'],
    ['cloudflare.daily_r2_billed_usage_cost',periodStart,periodEnd,'0.1']
  ])
})

test('Cloudflare marks a saved daily currency partition comparable only with explicit metered billed amounts and one known cycle', async () => {
  const rows = [
    {...billingRow,ServiceName:'R2',BilledCost:0},
    {...billingRow,ServiceName:'Workers',BilledCost:-0.125},
    {...billingRow,BillingCurrency:'EUR',ServiceName:'Workers',BilledCost:1},
    {...billingRow,BillingCurrency:'EUR',ServiceName:'R2',BilledCost:undefined,ContractedCost:2},
    {...billingRow,BillingCurrency:'GBP',BillingAccountId:undefined,BilledCost:3},
    {...billingRow,BillingCurrency:'CAD',BillingPeriodStart:undefined,BilledCost:4},
    {...billingRow,BillingCurrency:'JPY',ServiceName:'Workers',BilledCost:5},
    {...billingRow,BillingCurrency:'JPY',ServiceName:'R2',BillingPeriodStart:'2026-11-15T00:00:00Z',BilledCost:6}
  ]
  const snapshot = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing(rows) : denied())
  assert.deepEqual(snapshot.costObservations?.map(row => row.completeness),Array(8).fill('unknown'))
  const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,withUsageInfo(async input =>
    String(input).includes('/billable-usage?') ? billing(rows) : denied()))
  assert.deepEqual(page.observations.map(row=>[row.currency,row.value,row.completeness]),[
    ['USD','0','complete'],['USD','-0.125','complete'],['EUR','1','partial'],['EUR','2','partial'],
    ['GBP','3','partial'],['CAD','4','partial'],['JPY','5','partial'],['JPY','6','partial']
  ])
  const records = await mapCostRecords('cloudflare','cloudflare-fixture',page.observations)
  assert.deepEqual(records.filter(row=>row.completeness === 'complete').map(row=>[row.billingCurrency,row.billedCost]),
    [['USD','0'],['USD','-0.125']])
})

test('Cloudflare rejects missing and mismatched billing data without fabricating zero or erasing valid analytics', async () => {
  for (const response of [
    () => billing([]),
    () => billing([{...billingRow,BilledCost:undefined}]),
    () => billing([{...billingRow,BillingAccountId:'b'.repeat(32)}]),
    denied
  ]) {
    const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
      const url = String(input)
      if (url.endsWith('/client/v4/graphql')) return Response.json({data:data({workers:[],r2:[],kv:[]})})
      if (url.endsWith('/billable-usage')) return response()
      return denied()
    })
    assert.deepEqual(page.observations.map(row => row.metricId),['cloudflare.d1_analytics_rows_read','cloudflare.d1_analytics_rows_written',
      'cloudflare.d1_analytics_read_queries','cloudflare.d1_analytics_write_queries'])
    assert.ok(page.refreshMetricIds?.includes('cloudflare.current_period_billed_usage_cost'))
  }
})

test('Cloudflare accepts the documented PayGo launch fields and partitions costs without double-counting', async () => {
  const v1Launch = {
    BillingCurrency:'USD', BillingPeriodStart:billingStart, ChargePeriodStart:periodStart, ChargePeriodEnd:periodEnd,
    ServiceName:'Workers Standard', ServiceFamilyName:'Workers', ContractedCost:0.1
  }
  const rows = [
    v1Launch,
    {...billingRow,ServiceName:'Workers Standard',ServiceFamilyName:'Workers',BillingPeriodStart:'2026-11-01T00:00:00Z',BilledCost:0.2},
    {...billingRow,ServiceName:'R2 Storage',ServiceFamilyName:'R2',BilledCost:0},
    {...billingRow,ServiceName:'Another cloud service',BillingCurrency:'EUR',BilledCost:1.1}
  ]
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing(rows) : denied())
  const costs = page.observations.filter(point => point.kind === 'cost')
  const secondBillingStart = '2026-11-01T00:00:00.000Z'
  assert.deepEqual(costs.map(row => [row.metricId,row.value,row.currency,row.periodStart,row.periodEnd]),[
    ['cloudflare.workers_billed_usage_cost','0.1','USD',billingStart,undefined],
    ['cloudflare.workers_billed_usage_cost','0.2','USD',secondBillingStart,undefined],
    ['cloudflare.r2_billed_usage_cost','0','USD',billingStart,undefined],
    ['cloudflare.other_billed_usage_cost','1.1','EUR',billingStart,undefined]
  ])
  assert.ok(costs.every(row => row.coverage === 'account' && row.resourceId === 'account/billing-period/' + row.periodStart))
  assert.ok(!page.costObservations?.some(row=>row.metricId==='cloudflare.daily_workers_billed_usage_cost'))
})

test('Cloudflare keeps metered Workers consumption when the reported subscription is unverified', async () => {
  const workers = {
    ...billingRow, ServiceFamilyName:'Workers', ServiceName:'Workers Standard',
    SubscriptionId:'worker-subscription-fixture', ConsumedUnit:'Requests'
  }
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
    if (!String(input).endsWith('/billable-usage')) return denied()
    return billing([
      {...workers,ConsumedQuantity:320},
      {...workers,ChargePeriodStart:'2026-11-28T00:00:00Z',ChargePeriodEnd:periodStart,ConsumedQuantity:100},
      {...workers,ConsumedQuantity:42,ConsumedUnit:'GB-months'},
      {...billingRow,ServiceFamilyName:'R2',ServiceName:'R2 Infrequent Access Class A Operations',ConsumedUnit:'Operations',ConsumedQuantity:40}
    ])
  })
  assert.deepEqual(page.observations.filter(row => row.kind !== 'cost').map(row => [
    row.metricId,row.value,row.kind,row.unit,row.periodStart,row.periodEnd,row.resetAt
  ]),[
    ['cloudflare.workers_standard_metered_requests','420','period_total','requests',billingStart,undefined,undefined]
  ])
})

test('Cloudflare keeps R2 Standard storage in byte-months without a verified plan', async () => {
  const storage = {
    ...billingRow, BillingPeriodStart:'2026-11-28T00:00:00Z', ServiceFamilyName:'R2',
    ServiceName:'R2 Standard Storage', ConsumedUnit:'GB-months'
  }
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing([
      {...storage,ChargePeriodStart:storage.BillingPeriodStart,ChargePeriodEnd:periodStart,
        ConsumedQuantity:0.125,SubscriptionId:'test-subscription-1'},
      {...storage,ConsumedQuantity:0.0000000005,SubscriptionId:'test-subscription-1'},
      {...storage,ServiceName:'R2 Infrequent Access Storage',ConsumedQuantity:400}
    ]) : denied())
  assert.deepEqual(page.observations.filter(row => row.kind !== 'cost').map(row => [
    row.metricId,row.value,row.unit,row.kind
  ]),[['cloudflare.r2_standard_metered_storage','125000000.5','byte_months','period_total']])
})

const r2BillingMeter = {
  ...billingRow, BillingPeriodStart:periodStart, ServiceFamilyName:'R2',
  ServiceName:'R2 Standard Class A Operations', ConsumedUnit:'Operations', SubscriptionId:'fixture-r2-subscription'
};
const r2MeterId = 'cloudflare.r2_standard_metered_class_a';

test('Cloudflare withholds ambiguous R2 quantities and scopes their snapshot retirement to the meter', async () => {
  const first = {...r2BillingMeter,ConsumedQuantity:100};
  const later = {...first,ChargePeriodStart:periodEnd,ChargePeriodEnd:'2026-12-01T00:00:00Z',ConsumedQuantity:25};
  const otherMeter = {...first,ServiceName:'R2 Standard Class B Operations',ConsumedQuantity:0};
  const cases = [
    [first,first],
    [first,{...first,ConsumedUnit:'GB-months',ConsumedQuantity:25}],
    [first,{...later,ChargePeriodStart:'2026-11-29T23:00:00Z'}],
    [first,{...later,SubscriptionId:'other-r2-subscription'}],
    [first,{...later,BillingCurrency:'CAD'}],
    [first,{...first,BillingPeriodStart:'2026-11-01T00:00:00.000Z',ChargePeriodStart:'2026-11-01T00:00:00.000Z',
      ChargePeriodEnd:'2026-11-02T00:00:00.000Z',SubscriptionId:'earlier-r2-subscription'}],
    [first,{...later,ServiceFamilyName:'Workers'}],
    [first,{...later,ZoneId:'b'.repeat(32)}],
    [first,{...later,ChargePeriodStart:'2026-11-30T00:00:00.000001Z'}],
    [{...first,ChargePeriodStart:'2026-11-31T00:00:00Z'}],
    [{...first,ChargePeriodStart:first.ChargePeriodEnd}],
    [{...first,BillingPeriodStart:billingStart}],
    [{...first,SubscriptionId:undefined}],
    [{...first,ConsumedQuantity:'100'}],
    [{...first,BillingAccountId:undefined}]
  ];
  for (const rows of cases) {
    const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
      String(input).endsWith('/billable-usage') ? billing([...rows,otherMeter]) : denied());
    assert.ok(!page.observations.some(point=>point.metricId===r2MeterId),JSON.stringify(rows));
    assert.ok(page.observations.some(point=>point.metricId==='cloudflare.r2_standard_metered_class_b' && point.value==='0'));
    assert.equal(page.observations.some(point=>point.metricId==='cloudflare.r2_billed_usage_cost'),rows[0]!==rows[1]);
    const refresh = page.refreshResourceMetrics?.find(scope=>scope.resourceId==='account/billing-period');
    assert.equal(refresh?.metricIds.includes(r2MeterId) ?? false,rows.some(row=>row.BillingAccountId===accountId));
  }
});

test('Cloudflare R2 meters retain their exact closed usage cutoff without extending it to an open charge', async () => {
  const first = {...r2BillingMeter,ConsumedQuantity:0};
  const pending = {...first,ChargePeriodStart:periodEnd,ChargePeriodEnd:'2026-12-01T00:00:00Z',ConsumedQuantity:9};
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing([pending,first]) : denied());
  assert.deepEqual(page.observations.filter(point=>point.metricId===r2MeterId).map(row=>[
    row.value,row.periodStart,row.periodEnd,row.resetAt,row.completeness
  ]),[['0',periodStart,periodEnd,undefined,'unknown']]);
  const failed = await collectProviderPage('cloudflare',credentials,asOf,undefined,async () => denied());
  assert.ok(!failed.refreshResourceMetrics?.some(scope=>scope.metricIds.includes(r2MeterId)));
});

test('Cloudflare R2 withdraws an identified meter with only a future charge in the current cycle', async () => {
  const upcoming = '2026-12-01T00:00:00.000Z';
  const source = {...r2BillingMeter,ChargePeriodStart:upcoming,ChargePeriodEnd:'2026-12-02T00:00:00.000Z',ConsumedQuantity:20};
  const collect = (row: typeof source) => collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing([row]) : denied());
  const currentCycle = await collect(source);
  assert.deepEqual(currentCycle.observations,[]);
  assert.deepEqual(currentCycle.refreshResourceMetrics,[{ resourceId:'account/billing-period',descendants:true,metricIds:[r2MeterId] }]);
  const futureCycle = await collect({...source,BillingPeriodStart:upcoming});
  assert.deepEqual(futureCycle.observations,[]);
  assert.equal(futureCycle.refreshResourceMetrics,undefined);
  const nextNanosecond = '2026-11-30T10:00:00.000000001Z';
  const currentBoundary = await collect({...source,ChargePeriodStart:nextNanosecond});
  assert.deepEqual(currentBoundary.observations,[]);
  assert.deepEqual(currentBoundary.refreshResourceMetrics,currentCycle.refreshResourceMetrics);
  const futureBoundary = await collect({...source,BillingPeriodStart:nextNanosecond,ChargePeriodStart:nextNanosecond});
  assert.deepEqual(futureBoundary.observations,[]);
  assert.equal(futureBoundary.refreshResourceMetrics,undefined);

  const closed = {...r2BillingMeter,ConsumedQuantity:10};
  const mixed = (pending: typeof source) => collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing([closed,pending]) : denied());
  for (const pending of [
    {...source,SubscriptionId:'other-r2-subscription'},
    {...source,BillingCurrency:'EUR'},
    {...source,BillingPeriodStart:periodEnd}
  ]) {
    const ambiguous = await mixed(pending);
    assert.ok(!ambiguous.observations.some(point=>point.metricId===r2MeterId));
    assert.deepEqual(ambiguous.refreshResourceMetrics,currentCycle.refreshResourceMetrics);
  }
  const sameScope = await mixed(source);
  assert.equal(sameScope.observations.find(point=>point.metricId===r2MeterId)?.value,'10');
});

const workersSubscription = {
  id:'worker-subscription-fixture',periodStart:'2026-11-28T00:00:00.000Z',periodEnd:'2026-12-28T00:00:00.000Z'
}
const workersCharge = {
  ...billingRow, BillingPeriodStart:'2026-11-28T09:00:00+09:00', ServiceFamilyName:'Workers',
  ServiceName:'Workers Standard', SubscriptionId:workersSubscription.id, ChargeClass:null,
  ConsumedUnit:'Requests', ConsumedQuantity:0, PricingQuantity:0, CumulatedPricingQuantity:0
}
const workersFirstDay = {...workersCharge,ChargePeriodStart:workersSubscription.periodStart,ChargePeriodEnd:periodStart}
const decodeBillable = (result: object[], observedAt = asOf) => cloudflareBillableUsage(
  parseLosslessJson(JSON.stringify({success:true,errors:[],result})),accountId,
  {manifest:findProvider('cloudflare')!,asOf:observedAt,resourceId:'account'})

const d1Read = {...workersCharge, ServiceFamilyName:'D1', ServiceName:' D1 - Rows Read ', ConsumedUnit:'Rows', ConsumedQuantity:38}
const kvRead = {...workersCharge, ServiceFamilyName:'Workers KV', ServiceName:'WORKER_KV_READS', ConsumedUnit:'Count', ConsumedQuantity:120}

test('dated billing requires every whole-day subscription and preserves zero with the sorted original IDs',async()=>{
  const subscriptions = [
    usageSubscription('z-last',periodStart),usageSubscription('A-first',billingStart,periodEnd),
    usageSubscription('preceding','2026-10-10T00:00:00Z',periodStart),usageSubscription('following',periodEnd)
  ]
  const rows = [
    {...billingRow,SubscriptionId:'z-last',ServiceName:'Workers',BilledCost:0,ZoneId:'b'.repeat(32)},
    {...billingRow,SubscriptionId:'A-first',ServiceName:'R2',BillingCurrency:'EUR',BilledCost:2}
  ]
  const calls:string[] = []
  const page = await collectCloudflareHistoricalBillingPage(findProvider('cloudflare')!,credentials,periodEnd,async(input,init)=>{
    const url = new URL(String(input))
    calls.push(url.pathname+url.search)
    assert.equal(init?.method,'GET')
    assert.ok(init?.signal instanceof AbortSignal)
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
    return isUsageInfo(input) ? usageInfo(subscriptions) : billing(rows)
  })
  assert.deepEqual(calls,[
    '/client/v4/accounts/'+accountId+'/billable-usage/info',
    '/client/v4/accounts/'+accountId+'/billable-usage?from=2026-10-29&to=2026-11-30'
  ])
  assert.deepEqual(page.cloudflareBillingSubscriptionIds,['A-first','z-last'])
  assert.deepEqual(page.observations.map(point=>[point.currency,point.value,point.completeness]),[
    ['USD','0','complete'],['EUR','2','complete']
  ])
  assert.deepEqual(page.observations[0]?.costEvidence?.cloudflareZoneBilledCost?.zones.map(zone=>zone.amount),['0'])
  const unaligned = await collectCloudflareHistoricalBillingPage(findProvider('cloudflare')!,credentials,periodEnd,async input =>
    isUsageInfo(input) ? usageInfo(subscriptions) : billing([rows[0]!,{
      ...rows[1],BillingCurrency:'USD',BillingPeriodStart:'2026-11-11T00:00:00Z'
    }]))
  assert.deepEqual(unaligned.cloudflareBillingSubscriptionIds,['A-first','z-last'])
  assert.deepEqual(unaligned.observations.map(point=>[
    point.completeness,point.costEvidence?.productBilledCostComplete,point.costEvidence?.cloudflareZoneBilledCost
  ]),[['partial',true,undefined],['partial',true,undefined]])
})

test('unproven historical subscription scope leaves disjoint billed lines partial and blocks known daily DB meters',async()=>{
  const first = usageSubscription('first')
  const second = usageSubscription('second')
  const d1 = {...d1Read,SubscriptionId:'first'}
  const kv = {...kvRead,SubscriptionId:'second'}
  const cases = [
    {subscriptions:[first,second],rows:[d1]},
    {subscriptions:[first,second],rows:[d1,{...kv,SubscriptionId:undefined}]},
    {subscriptions:[first,second],rows:[d1,kv,{...billingRow,SubscriptionId:'wrong',ServiceName:'Workers',BilledCost:0}]},
    {subscriptions:[first],rows:[{...d1,SubscriptionId:undefined},{...kv,ChargePeriodEnd:'2026-11-29T12:00:00Z'}]},
    {subscriptions:[{...first,end_timestamp:'2026-11-29T12:00:00Z'},{...second,start_timestamp:'2026-11-29T12:00:00Z'}],rows:[d1,kv]},
    {subscriptions:[{...first,start_timestamp:'2026-11-29T00:00:00.000000001Z'}],rows:[d1]}
  ]
  for (const {subscriptions,rows} of cases) {
    const page = await collectCloudflareHistoricalBillingPage(findProvider('cloudflare')!,credentials,periodEnd,async input =>
      isUsageInfo(input) ? usageInfo(subscriptions) : billing(rows))
    assert.equal(page.cloudflareBillingSubscriptionIds,undefined)
    assert.ok(page.observations.length > 0)
    assert.ok(page.observations.every(point=>point.kind==='cost' && point.completeness==='partial' &&
      !point.costEvidence?.productBilledCostComplete && !point.costEvidence?.cloudflareZoneBilledCost))
    assert.deepEqual(page.cloudflareDailyMeterBlock,{reportedDate:'2026-11-29',metricIds:[
      'cloudflare.daily_d1_metered_rows_read',...(rows.length>1 ? ['cloudflare.daily_kv_metered_keys_read'] : [])
    ]})
  }
})

test('an exact charge with unverified account, amount or anchor cannot represent its subscription',async()=>{
  const manifest = findProvider('cloudflare')!
  const subscriptions = [usageSubscription('first'),usageSubscription('second')]
  const usd = {...billingRow,SubscriptionId:'first',ServiceName:'Workers',BilledCost:0}
  const eur = {...billingRow,SubscriptionId:'second',BillingCurrency:'EUR',ServiceName:'R2 Standard Class A Operations'}
  for (const row of [
    {...eur,BillingAccountId:undefined},
    {...eur,ChargeCategory:undefined},
    {...eur,BillingPeriodStart:undefined},
    {...eur,BillingPeriodStart:periodEnd},
    {...eur,BillingPeriodStart:'2026-11-10T00:00:00.000000001Z'},
    {...eur,BillingPeriodStart:'2026-12-01T00:00:00Z'},
    {...eur,BilledCost:undefined,ContractedCost:1}
  ]) {
    const page = await collectCloudflareHistoricalBillingPage(manifest,credentials,periodEnd,async input =>
      isUsageInfo(input) ? usageInfo(subscriptions) : billing([usd,row]))
    assert.equal(page.cloudflareBillingSubscriptionIds,undefined,JSON.stringify(row))
    assert.equal(page.observations.find(point=>point.currency==='USD')?.completeness,'partial',JSON.stringify(row))
  }
})

test('one whole-day subscription supports absent IDs but cannot certify an empty response',async()=>{
  const manifest = findProvider('cloudflare')!
  const fetcher = (rows:object[]):typeof fetch => async input=>isUsageInfo(input) ? usageInfo([usageSubscription('only')])
    : String(input).includes('/billable-usage?') ? billing(rows) : denied()
  const d1 = {...d1Read,SubscriptionId:undefined,BilledCost:0,ConsumedQuantity:0}
  const manual = await collectCloudflareHistorical(manifest,credentials,periodEnd,fetcher([d1]))
  assert.deepEqual(manual.cloudflareBillingSubscriptionIds,['only'])
  assert.deepEqual(manual.observations.map(point=>[point.metricId,point.value,point.completeness]),[
    ['cloudflare.daily_d1_billed_usage_cost','0','complete'],['cloudflare.daily_d1_metered_rows_read','0','complete']
  ])
  const duplicate = await collectCloudflareHistoricalBillingPage(manifest,credentials,periodEnd,fetcher([
    d1,{...d1,SubscriptionId:'only'}
  ]))
  assert.deepEqual(duplicate.observations,[])
  assert.equal(duplicate.cloudflareBillingOmissions?.charges.length,1)
  const empty = await collectCloudflareHistoricalBillingPage(manifest,credentials,periodEnd,fetcher([]))
  assert.deepEqual(empty.observations,[])
  assert.equal(empty.cloudflareBillingSubscriptionIds,undefined)
  assert.equal(empty.cloudflareDailyMeterBlock,undefined)
  assert.deepEqual(empty.sources,[{id:'billing',status:'no_data'}])
})

test('historical usage info source failures and exclusions skip the metered read without disturbing analytics',async()=>{
  const outcomes = [
    {response:denied,error:'unauthorized'},
    {response:()=>new Response(null,{status:429,headers:{'Retry-After':'120'}}),error:'rate_limited'},
    {response:()=>Response.json({success:true,errors:[],result:{covered:true,subscriptions:[{id:'wrong'}]}}),error:'invalid_response'},
    {response:()=>usageInfo([],false),restriction:'plan_required'},
    {response:()=>usageInfo([usageSubscription('future',periodEnd)])}
  ] as const
  for (const outcome of outcomes) {
    let usageReads=0
    const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,async(input,init)=>{
      if (isUsageInfo(input)) return outcome.response()
      if (String(input).includes('/billable-usage?')) { usageReads++; return billing([d1Read]) }
      const {operationName} = JSON.parse(init?.body as string)
      return operationName==='AccountUsage' ? Response.json({data:data()}) : denied()
    })
    assert.equal(usageReads,0)
    assert.ok(page.observations.length>0 && page.observations.every(point=>point.kind!=='cost'))
    assert.deepEqual(page.sources?.find(source=>source.id==='billing'),{id:'billing',status:'unavailable',
      ...('error' in outcome && {error:outcome.error}),...('restriction' in outcome && {restriction:outcome.restriction})
    })
    if ('error' in outcome && outcome.error==='rate_limited') assert.ok(page.retryAt!>Date.now())
    assert.equal(page.cloudflareBillingSubscriptionIds,undefined)
    assert.equal(page.cloudflareDailyMeterBlock,undefined)
  }
})

test('historical usage info times out once before any dated charge request',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const requested = Promise.withResolvers<AbortSignal>()
  const calls:string[] = []
  const page = collectCloudflareHistoricalBillingPage(findProvider('cloudflare')!,credentials,periodEnd,async(input,init)=>{
    calls.push(String(input))
    if (!isUsageInfo(input)) return billing([billingRow])
    requested.resolve(init?.signal as AbortSignal)
    return new Promise<Response>(()=>{})
  })
  const signal = await requested.promise
  t.mock.timers.tick(timeoutMs)
  await assert.rejects(page,{code:'timeout'})
  assert.equal(signal.aborted,true)
  assert.deepEqual(calls,['https://api.cloudflare.com/client/v4/accounts/'+accountId+'/billable-usage/info'])
})

test('Cloudflare reads the exact Workers Paid D1 and KV meters with their native units and allowances', () => {
  const {observations,workersAllowance} = decodeBillable([
    d1Read,
    {...d1Read,ServiceName:'d1_rows_written',ConsumedQuantity:1},
    kvRead,
    {...kvRead,ServiceName:'KV Writes',ConsumedUnit:'Keys',ConsumedQuantity:0},
    {...kvRead,ServiceName:'worker_kv_deletes',ConsumedUnit:'Keys',ConsumedQuantity:2},
    {...kvRead,ServiceName:'KV Lists',ConsumedUnit:'Requests',ConsumedQuantity:3},
    {...d1Read,ServiceName:'D1 - Storage',ConsumedUnit:'GB-months',ConsumedQuantity:0.125},
    {...kvRead,ServiceName:'worker_kv_storage',ConsumedUnit:'Gigabyte-month',ConsumedQuantity:0.0000000005},
    {...d1Read,ServiceName:'D1 – Rows Read',ConsumedQuantity:999},
    {...kvRead,ServiceName:'KV Keys Written',ConsumedQuantity:999}
  ])
  assert.deepEqual(observations.filter(row => row.kind !== 'cost').map(row => [row.metricId,row.value,row.unit]),[
    ['cloudflare.d1_metered_rows_read','38','rows'],['cloudflare.d1_metered_rows_written','1','rows'],
    ['cloudflare.kv_metered_keys_read','120','count'],['cloudflare.kv_metered_keys_written','0','count'],
    ['cloudflare.kv_metered_keys_deleted','2','count'],['cloudflare.kv_metered_list_requests','3','requests'],
    ['cloudflare.d1_metered_storage','125000000','byte_months'],['cloudflare.kv_metered_storage','0.5','byte_months']
  ])
  assert.equal(workersAllowance?.subscriptionId,workersSubscription.id)
  const verified = workersAllowance!.confirm(workersSubscription)
  assert.deepEqual(verified.observations.filter(row => row.kind === 'limit').map(row => [row.metricId,row.value,row.unit]),[
    ['cloudflare.d1_included_rows_read','25000000000','rows'],['cloudflare.d1_included_rows_written','50000000','rows'],
    ['cloudflare.kv_included_keys_read','10000000','count'],['cloudflare.kv_included_keys_written','1000000','count'],
    ['cloudflare.kv_included_keys_deleted','1000000','count'],['cloudflare.kv_included_list_requests','1000000','requests']
  ])
  assert.ok(verified.observations.filter(row=>row.kind !== 'cost' && row.kind !== 'limit').every(row=>!row.periodEnd))
  assert.equal(verified.forecast,undefined)
})

test('Cloudflare verifies only gap-free D1 and KV usage through the last closed UTC day', () => {
  const receipt = '2026-11-30T10:05:00.000Z'
  const {workersAllowance} = decodeBillable([
    {...d1Read,ChargePeriodStart:workersSubscription.periodStart,ChargePeriodEnd:periodStart,ConsumedQuantity:5},
    d1Read,
    kvRead
  ])
  const verified = workersAllowance?.confirm(workersSubscription,receipt).observations ?? []
  const d1 = verified.find(row => row.metricId === 'cloudflare.d1_metered_rows_read')
  const kv = verified.find(row => row.metricId === 'cloudflare.kv_metered_keys_read')
  assert.deepEqual([d1?.value,d1?.coverage,d1?.completeness,d1?.quotaAccountId,d1?.periodEnd,d1?.observedAt],
    ['43','account','complete',accountId,workersSubscription.periodEnd,receipt])
  assert.deepEqual([kv?.value,kv?.completeness,kv?.periodEnd,kv?.observedAt],['120','unknown',undefined,asOf])
  assert.equal(verified.find(row => row.metricId === 'cloudflare.kv_included_keys_read')?.observedAt,receipt)
})

test('Cloudflare withholds D1 totals when a same-meter usage record is ambiguous', async () => {
  const d1 = 'cloudflare.d1_metered_rows_read'
  const dailyD1 = 'cloudflare.daily_d1_metered_rows_read'
  for (const conflict of [
    d1Read,
    {...d1Read,ChargePeriodStart:'2026-11-29T11:00:00.000Z'},
    {...d1Read,ConsumedQuantity:null,PricingQuantity:300},
    {...d1Read,ConsumedUnit:'requests'},
    {...d1Read,ConsumedQuantity:-1},
    {...d1Read,ConsumedQuantity:1.5},
    {...d1Read,ChargePeriodStart:null},
    {...d1Read,ChargePeriodEnd:'2026-11-30T00:00:00.000001Z'},
    {...d1Read,ChargePeriodEnd:'invalid'},
    {...d1Read,BillingPeriodStart:null},
    {...d1Read,BillingAccountId:null},
    {...d1Read,ZoneName:'zone.example'},
    {...d1Read,ChargeClass:'Correction'}
  ]) {
    const snapshot = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
      String(input).endsWith('/billable-usage') ? billing([d1Read,conflict,kvRead]) : denied())
    assert.ok(!snapshot.observations.some(row => row.metricId === d1),JSON.stringify(conflict))
    assert.ok(snapshot.observations.some(row => row.metricId === 'cloudflare.kv_metered_keys_read'),JSON.stringify(conflict))
    assert.ok(snapshot.observations.some(row => row.kind === 'cost'),JSON.stringify(conflict))
    assert.ok(!snapshot.historicalObservations?.some(row => row.metricId === dailyD1),JSON.stringify(conflict))
    assert.ok(snapshot.historicalObservations?.some(row => row.metricId === 'cloudflare.daily_kv_metered_keys_read'),JSON.stringify(conflict))
    const historical = await collectCloudflareHistoricalBillingPage(findProvider('cloudflare')!,credentials,periodEnd,
      historicalBilling([d1Read,conflict,kvRead]))
    assert.ok(!historical.observations.some(row => row.metricId === dailyD1),JSON.stringify(conflict))
    assert.ok(historical.observations.some(row => row.metricId === 'cloudflare.daily_kv_metered_keys_read'),JSON.stringify(conflict))
    for (const page of [snapshot,historical]) {
      assert.deepEqual(page.cloudflareDailyMeterBlock,{reportedDate:'2026-11-29',metricIds:[dailyD1]},JSON.stringify(conflict))
    }
  }
})

test('Cloudflare publishes proven daily D1 and KV consumption on billing history and the latest snapshot day', async () => {
  const older = {...d1Read,ChargePeriodStart:workersSubscription.periodStart,ChargePeriodEnd:periodStart,ConsumedQuantity:12}
  const newer = {...d1Read,ChargePeriodStart:'2026-11-30T00:00:00.000001Z',ChargePeriodEnd:'2026-11-30T09:00:00.000Z'}
  const rows = [{...d1Read,ConsumedQuantity:0},older,newer,kvRead,
    {...kvRead,ServiceName:'worker_kv_storage',ConsumedUnit:'GB-months',ConsumedQuantity:0.0000000005}]
  const manifest = findProvider('cloudflare')!
  const historical = await collectCloudflareHistoricalBilling(manifest,credentials,periodEnd,historicalBilling(rows))
  const snapshot = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing(rows) : denied())
  for (const points of [historical,snapshot.historicalObservations ?? []]) {
    assert.deepEqual(points.filter(row => row.kind !== 'cost').map(row => [
      row.metricId,row.value,row.unit,row.periodStart,row.periodEnd,row.reportedDate,row.coverage,row.completeness,row.resourceId,row.costEvidence
    ]),[
      ['cloudflare.daily_d1_metered_rows_read','0','rows',periodStart,periodEnd,'2026-11-29','account','complete','account',undefined],
      ['cloudflare.daily_kv_metered_keys_read','120','count',periodStart,periodEnd,'2026-11-29','account','complete','account',undefined],
      ['cloudflare.daily_kv_metered_storage','0.5','byte_months',periodStart,periodEnd,'2026-11-29','account','complete','account',undefined]
    ])
  }
  assert.ok((await mapCostRecords('cloudflare','connection',historical)).every(row => !row.metricId.includes('_metered_')))
  assert.ok(snapshot.costObservations?.every(row => row.kind === 'cost'))
})

test('Cloudflare identifies a daily native meter blocked by a revised charge in snapshot and backfill', async () => {
  const manifest = findProvider('cloudflare')!
  const revised = [d1Read,kvRead,{...d1Read,ConsumedUnit:'incorrect',ChargePeriodEnd:'2026-11-29T23:59:59Z'}]
  const read = withUsageInfo(async input => String(input).includes('/billable-usage') ? billing(revised) : denied())
  const snapshot = await collectProviderPage('cloudflare',credentials,asOf,undefined,read)
  const history = await collectCloudflareHistorical(manifest,credentials,periodEnd,read)
  const billingOnly = await collectCloudflareHistoricalBillingPage(manifest,credentials,periodEnd,read)
  for (const [page,daily] of [[snapshot,snapshot.historicalObservations],[history,history.observations],
    [billingOnly,billingOnly.observations]] as const) {
    assert.deepEqual(page.cloudflareDailyMeterBlock,{reportedDate:'2026-11-29',metricIds:['cloudflare.daily_d1_metered_rows_read']})
    assert.ok(daily?.some(point => point.metricId === 'cloudflare.daily_kv_metered_keys_read'))
    assert.ok(!daily?.some(point => point.metricId === 'cloudflare.daily_d1_metered_rows_read'))
  }
})

test('Cloudflare refreshes only account billing-period meters explicitly represented in the successful response', async () => {
  const read = (result: object[]) => collectProviderPage('cloudflare',credentials,asOf,undefined,async input =>
    String(input).endsWith('/billable-usage') ? billing(result) : denied())
  const page = await read([d1Read,d1Read,kvRead,{...kvRead,ServiceName:'KV Writes',BillingAccountId:null}])
  assert.deepEqual(page.refreshResourceMetrics?.find(scope=>scope.resourceId==='account/billing-period'),
    {resourceId:'account/billing-period',descendants:true,metricIds:['cloudflare.d1_metered_rows_read','cloudflare.kv_metered_keys_read']})
  assert.ok(!page.observations.some(point => point.metricId === 'cloudflare.d1_metered_rows_read'))
  assert.ok(page.observations.some(point => point.metricId === 'cloudflare.kv_metered_keys_read'))
  assert.equal((await read([])).refreshResourceMetrics,undefined)
  assert.equal((await read([{...d1Read,BillingAccountId:'b'.repeat(32)}])).refreshResourceMetrics,undefined)
})

test('Cloudflare leaves daily meter history alone when billing is unavailable, empty, or unrecognized', async () => {
  const manifest = findProvider('cloudflare')!
  for (const read of [
    denied,
    () => billing([]),
    () => billing([{...d1Read,ServiceName:'unrecognized D1 label'}]),
    () => billing([{...d1Read,ChargePeriodStart:'broken',ChargePeriodEnd:periodStart}]),
    () => billing([{...d1Read,ChargePeriodStart:null,ChargePeriodEnd:null,BillingPeriodStart:null}]),
    () => billing([{...d1Read,BillingAccountId:null}]),
    () => billing([{...d1Read,BillingAccountId:'b'.repeat(32)}]),
    () => billing([{...d1Read,BillingAccountId:'b'.repeat(32),ChargePeriodEnd:'2026-11-29T12:00:00Z'}])
  ]) {
    const fetcher = withUsageInfo(async input => String(input).includes('/billable-usage') ? read() : denied())
    const snapshot = await collectProviderPage('cloudflare',credentials,asOf,undefined,fetcher)
    const history = await collectCloudflareHistorical(manifest,credentials,periodEnd,fetcher)
    assert.equal(snapshot.cloudflareDailyMeterBlock,undefined)
    assert.equal(history.cloudflareDailyMeterBlock,undefined)
  }
})

test('Cloudflare retains explicit daily meter blockers when malformed historical charges invalidate the cost report', async () => {
  const manifest = findProvider('cloudflare')!
  const read = historicalBilling([{...d1Read,ChargePeriodEnd:'broken'}])
  const page = await collectCloudflareHistoricalBillingPage(manifest,credentials,periodEnd,read)
  assert.deepEqual(page.observations,[])
  assert.deepEqual(page.cloudflareDailyMeterBlock,{reportedDate:'2026-11-29',metricIds:['cloudflare.daily_d1_metered_rows_read']})
  assert.deepEqual(page.sources,[{id:'billing',status:'unavailable',error:'invalid_response'}])
  await assert.rejects(collectCloudflareHistoricalBilling(manifest,credentials,periodEnd,read),{code:'invalid_response'})
})

test('Cloudflare binds explicit Workers consumption to the confirmed anchor and renewal', () => {
  const {observations,workersAllowance} = decodeBillable([
    {...workersCharge,ConsumedQuantity:125,PricingQuantity:57,CumulatedPricingQuantity:57},workersFirstDay,
    {...workersCharge,ConsumedUnit:'CPU milliseconds',ConsumedQuantity:1.25},
    {...workersFirstDay,ConsumedUnit:'CPU milliseconds',ConsumedQuantity:0.5},
    {...workersFirstDay,BillingPeriodStart:billingStart,ChargePeriodStart:billingStart,ChargePeriodEnd:workersSubscription.periodStart,
      SubscriptionId:'historical-subscription',ConsumedQuantity:901}
  ])
  assert.ok(observations.every(row => row.kind !== 'limit'))
  assert.equal(workersAllowance?.subscriptionId,workersSubscription.id)
  const {observations:confirmed} = workersAllowance!.confirm(workersSubscription)
  assert.deepEqual(confirmed.filter(row => row.periodEnd !== undefined).map(row => [
    row.metricId,row.value,row.resourceId,row.periodStart,row.periodEnd,row.resetAt,row.coverage,row.completeness,
    row.quotaAccountId,row.quotaLimitKind
  ]).sort((a,b) => String(a[0]).localeCompare(String(b[0]))),[
    ['cloudflare.workers_standard_included_cpu_ms','30000000','account/billing-period/2026-11-28T00:00:00.000Z',
      '2026-11-28T00:00:00.000Z','2026-12-28T00:00:00.000Z','2026-12-28T00:00:00.000Z','account','complete',accountId,'finite'],
    ['cloudflare.workers_standard_included_requests','10000000','account/billing-period/2026-11-28T00:00:00.000Z',
      '2026-11-28T00:00:00.000Z','2026-12-28T00:00:00.000Z','2026-12-28T00:00:00.000Z','account','complete',accountId,'finite'],
    ['cloudflare.workers_standard_metered_cpu_ms','1.75','account/billing-period/2026-11-28T00:00:00.000Z',
      '2026-11-28T00:00:00.000Z','2026-12-28T00:00:00.000Z','2026-12-28T00:00:00.000Z','account','complete',accountId,undefined],
    ['cloudflare.workers_standard_metered_requests','125','account/billing-period/2026-11-28T00:00:00.000Z',
      '2026-11-28T00:00:00.000Z','2026-12-28T00:00:00.000Z','2026-12-28T00:00:00.000Z','account','complete',accountId,undefined]
  ])
  assert.deepEqual(confirmed.filter(row => row.kind === 'cost'),observations.filter(row => row.kind === 'cost'))
  assert.deepEqual(confirmed.filter(row => row.periodStart === billingStart),observations.filter(row => row.periodStart === billingStart))
})

test('Cloudflare preserves an explicit zero across fully covered Workers charge periods', () => {
  const {workersAllowance} = decodeBillable([workersFirstDay,workersCharge,
    {...workersCharge,ConsumedUnit:'Milliseconds',ConsumedQuantity:null}])
  const confirmed = workersAllowance?.confirm(workersSubscription).observations ?? []
  assert.deepEqual(confirmed.filter(row => row.kind !== 'cost').map(row => [row.metricId,row.value,row.periodEnd]),[
    ['cloudflare.workers_standard_metered_requests','0','2026-12-28T00:00:00.000Z'],
    ['cloudflare.workers_standard_included_requests','10000000','2026-12-28T00:00:00.000Z'],
    ['cloudflare.workers_standard_included_cpu_ms','30000000','2026-12-28T00:00:00.000Z']
  ])
  assert.deepEqual(mapProviderQuotaWindows('cloudflare','connection',confirmed).map(window => [window.used,window.limit,window.resetAt]),[
    ['0','10000000','2026-12-28T00:00:00.000Z'],[null,'30000000','2026-12-28T00:00:00.000Z']
  ])
})

test('Cloudflare includes the verified midnight cycle baseline before three complete Workers days', () => {
  const nextDay = '2026-12-01T00:00:00.000Z'
  const {workersAllowance} = decodeBillable([
    {...workersFirstDay,ConsumedQuantity:5},
    {...workersCharge,ConsumedQuantity:7},
    {...workersCharge,ChargePeriodStart:periodEnd,ChargePeriodEnd:nextDay,ConsumedQuantity:11}
  ],'2026-12-01T10:00:00.000Z')
  assert.deepEqual(workersAllowance?.confirm(workersSubscription).forecast,[{
    metricId:'cloudflare.workers_standard_metered_requests',usdPrices:true,
    history:[[nextDay,'23'],[periodEnd,'12'],[periodStart,'5'],[workersSubscription.periodStart,'0']]
  }])
})

test('Cloudflare withholds the Workers allowance when the subscription or active anchor cannot be confirmed', () => {
  const {observations,workersAllowance} = decodeBillable([workersFirstDay,workersCharge])
  for (const subscription of [
    {...workersSubscription,id:'another-subscription'},
    {...workersSubscription,periodStart:billingStart},
    {...workersSubscription,periodStart:'2026-11-28T00:00:00.001Z'},
    {...workersSubscription,periodEnd:asOf}
  ]) assert.deepEqual(workersAllowance?.confirm(subscription),{observations},JSON.stringify(subscription))
  for (const rows of [
    [workersFirstDay,{...workersCharge,SubscriptionId:'another-subscription',ConsumedUnit:'ms'}],
    [workersFirstDay,{...workersCharge,SubscriptionId:null}],
    [{...workersCharge,BillingAccountId:null}],
    [{...workersCharge,ChargeCategory:null}],
    [{...workersCharge,ZoneName:'zone.example'}],
    [{...workersCharge,BillingPeriodStart:'2026-11-28T00:00:00.000001Z'}],
    [{...workersCharge,ChargeClass:'Correction'}],
    [{...workersCharge,BilledCost:-1}]
  ]) assert.equal(decodeBillable(rows).workersAllowance,undefined,JSON.stringify(rows))
})

test('Cloudflare keeps the Workers limit without utilization when charge coverage is incomplete', () => {
  for (const rows of [
    [workersCharge],
    [workersFirstDay],
    [workersFirstDay,workersCharge,workersCharge],
    [workersFirstDay,{...workersCharge,ConsumedQuantity:null}],
    [workersFirstDay,{...workersCharge,ChargePeriodEnd:null}],
    [workersFirstDay,{...workersCharge,ChargePeriodEnd:'2026-11-30T00:00:00.000001Z'}],
    [workersFirstDay,{...workersCharge,ChargePeriodStart:'2026-11-29T00:00:00.001Z'}],
    [workersFirstDay,{...workersCharge,ChargePeriodStart:'2026-11-28T23:59:59.999Z'}],
    [workersFirstDay,{...workersCharge,ChargeClass:'Correction'}],
    [workersFirstDay,{...workersCharge,ContractedCost:-1}],
    [workersFirstDay,{...workersCharge,BillingPeriodStart:billingStart}],
    [workersFirstDay,{...workersCharge,ChargePeriodEnd:asOf}]
  ]) {
    const {observations,workersAllowance} = decodeBillable(rows)
    const allowance = workersAllowance?.confirm(workersSubscription)
    const confirmed = allowance?.observations ?? []
    assert.equal(allowance?.forecast,undefined,JSON.stringify(rows))
    assert.deepEqual(confirmed.filter(row => row.kind !== 'limit'),observations,JSON.stringify(rows))
    assert.deepEqual(confirmed.filter(row => row.kind === 'limit').map(row => [row.value,row.periodEnd]),[
      ['10000000','2026-12-28T00:00:00.000Z']
    ],JSON.stringify(rows))
  }
})

test('Cloudflare keeps successful GraphQL groups and rated spend when a dataset reports an error', async () => {
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
    const url = String(input)
    if (url.endsWith('/client/v4/graphql')) {
      return Response.json({data:data({workers:null}),errors:[{message:'dataset unavailable',path:['viewer','accounts',0,'workers']}]})
    }
    if (url.endsWith('/billable-usage')) return billing([{...billingRow,BilledCost:0}])
    return denied()
  })
  assert.ok(!page.observations.some(row => row.metricId.includes('workers')))
  assert.ok(page.observations.some(row => row.metricId === 'cloudflare.d1_analytics_rows_read'))
  assert.equal(page.observations.find(row => row.metricId === 'cloudflare.current_period_billed_usage_cost')?.value,'0')
})

test('Cloudflare preserves a reported zero beside unavailable fields and marks an unrecognized sum invalid', async () => {
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
    if (!String(input).endsWith('/graphql')) return denied()
    return Response.json({data:data({workers:[{sum:{requests:null,errors:0}}],
      d1:[{sum:{unexpected:0}}],r2:[],kv:[]})})
  })
  assert.deepEqual(page.observations.map(p => [p.metricId,p.value]),[['cloudflare.workers_analytics_errors','0']])
  assert.deepEqual(page.sources?.find(source => source.id === 'analytics'),{id:'analytics',status:'available',error:'invalid_response'})
})

test('Cloudflare labels recognized Standard R2 classes as analytics without treating unclassified operations as billable', async () => {
  const page = await collectProviderPage('cloudflare',credentials,asOf,undefined,async input => {
    if (!String(input).endsWith('/graphql')) return denied()
    return Response.json({data:data({r2Standard:[
      {dimensions:{actionType:'PutObject'},sum:{requests:8}},
      {dimensions:{actionType:'UploadPart'},sum:{requests:3}},
      {dimensions:{actionType:'HeadObject'},sum:{requests:2}},
      {dimensions:{actionType:'DeleteObject'},sum:{requests:4}},
      {dimensions:{actionType:'GetBucketSippyConfiguration'},sum:{requests:6}}
    ]})})
  })
  assert.deepEqual(page.observations.filter(row => row.metricId.startsWith('cloudflare.r2_standard')).map(row =>
    [row.metricId,row.value,row.quality,row.periodStart,row.periodEnd]),[
    ['cloudflare.r2_standard_class_a_analytics','11','estimated',periodStart,periodEnd],
    ['cloudflare.r2_standard_class_b_analytics','2','estimated',periodStart,periodEnd]
  ])
})

test('targeted Cloudflare days with partial, uncertain or submillisecond bounds only sum exact daily rows',async () => {
  const cases = [
    {ChargePeriodEnd:'2026-11-29T12:00:00Z'},
    {ChargePeriodEnd:null},
    {ChargePeriodStart:null},
    {ChargePeriodEnd:'invalid'},
    {ChargePeriodStart:'2026-11-28T00:00:00Z',ChargePeriodEnd:'2026-11-29T00:00:00.000001Z'},
    {ChargePeriodStart:'2026-11-28T23:00:00.000001-01:00'},
    {ChargePeriodEnd:'2026-11-30T00:00:00.000000001Z'},
    {ChargePeriodStart:null,ChargePeriodEnd:null}
  ]
  for (const suspect of cases) {
    const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,withUsageInfo(async input =>
      String(input).includes('/billable-usage?') ? billing([
        {...billingRow,BilledCost:0},{...billingRow,BillingCurrency:'EUR',BilledCost:3},
        {...billingRow,BilledCost:80,...suspect}
      ]) : denied()))
    assert.deepEqual(page.observations.map(row => [row.currency,row.value,row.completeness]),
      [['USD','0','partial'],['EUR','3','complete']],JSON.stringify(suspect))
  }
})

test('Cloudflare history distinguishes disjoint bounds and an unidentifiable currency on an overlapping charge',async () => {
  const collect = (extra:object[]) => collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,withUsageInfo(async input =>
    String(input).includes('/billable-usage?') ? billing([billingRow,...extra]) : denied()))
  const unrelated = [
    {...billingRow,ChargePeriodStart:'bad',ChargePeriodEnd:periodStart},
    {...billingRow,ChargePeriodStart:periodEnd,ChargePeriodEnd:null},
    {...billingRow,ChargePeriodStart:null,ChargePeriodEnd:null,BillingPeriodStart:periodEnd}
  ]
  const safe = await collect(unrelated)
  assert.deepEqual(safe.observations.map(row => [row.value,row.completeness]),[['0.1','complete']])
  for (const BillingCurrency of [null,'?']) {
    const unsafe = await collect([{...billingRow,BillingCurrency,ChargePeriodEnd:null}])
    assert.deepEqual(unsafe.observations.map(row => [row.value,row.completeness]),[['0.1','partial']])
  }
})

test('partial-day-only historical billing supplies no daily amount and preserves independent analytics',async () => {
  async function sources(ChargePeriodEnd:string) {
    return collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,withUsageInfo(async input =>
      String(input).includes('/billable-usage?') ? billing([{...billingRow,ChargePeriodEnd}]) : Response.json({data:data()})))
  }
  const partial = await sources('2026-11-29T12:00:00Z')
  assert.deepEqual(partial.sources?.find(s => s.id === 'billing'),{id:'billing',status:'no_data'})
  assert.ok(partial.observations.length > 0 && partial.observations.every(row => row.kind !== 'cost'))
  const malformed = await sources('invalid')
  assert.deepEqual(malformed.sources?.find(s => s.id === 'billing'),{id:'billing',status:'unavailable',error:'invalid_response'})
  assert.ok(malformed.observations.length > 0 && malformed.observations.every(row => row.kind !== 'cost'))
})

test('daily proofs accept an equivalent precise UTC midnight and require a lossless stored billing anchor',async () => {
  const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,withUsageInfo(async input =>
    String(input).includes('/billable-usage?') ? billing([
      {...billingRow,BilledCost:0,ChargePeriodStart:'2026-11-29T09:00:00.000000000+09:00'},
      {...billingRow,BillingCurrency:'EUR',BillingPeriodStart:'2026-11-10T00:00:00.000001Z'}
    ]) : denied()))
  assert.deepEqual(page.observations.map(row => [row.currency,row.value,row.completeness]),
    [['USD','0','complete'],['EUR','0.1','partial']])
})

test('historical Cloudflare product rows without a common amount axis leave other currencies intact',async () => {
  const usd = {...billingRow,ServiceName:'Workers'}
  const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,withUsageInfo(async input =>
    String(input).includes('/billable-usage?') ? billing([
      usd,{...usd,BilledCost:null,ContractedCost:7},{...billingRow,ServiceName:'R2',BilledCost:3},
      {...billingRow,BillingCurrency:'JPY',ServiceName:'D1',BilledCost:0}
    ]) : denied()))
  assert.deepEqual(page.observations.map(row => [row.metricId,row.currency,row.value,row.completeness]),[
    ['cloudflare.daily_r2_billed_usage_cost','USD','3','partial'],
    ['cloudflare.daily_d1_billed_usage_cost','JPY','0','complete']
  ])
})

test('Cloudflare keeps billed amounts while identifying raw adjustments before product aggregation',async () => {
  const page = await collectCloudflareHistorical(findProvider('cloudflare')!,credentials,periodEnd,withUsageInfo(async input =>
    String(input).includes('/billable-usage?') ? billing([
      {...billingRow,ServiceName:'Workers',BilledCost:8},
      {...billingRow,ServiceName:'Workers',BilledCost:-3},
      {...billingRow,ServiceName:'R2',BilledCost:1,ChargeClass:'Correction'},
      {...billingRow,ServiceName:'Stream',BilledCost:2},
      {...billingRow,BillingCurrency:'EUR',ServiceName:'D1',BilledCost:0,ChargeClass:null}
    ]) : denied()))
  assert.deepEqual(page.observations.map(row=>[row.currency,row.value,row.completeness,row.costEvidence?.adjustment]),
    [['USD','5','complete',true],['USD','1','complete',true],['USD','2','complete',false],['EUR','0','complete',false]])
})
