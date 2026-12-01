import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/index.ts'
import {collectBunnyAccountReports,collectBunnyPage,collectBunnyResourcePage,listBunnyResources} from '../bunny/account.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
const at='2026-12-01T03:00:00.000Z',day='2026-11-30',credentials={apiKey:'fixture'}
const manifest=findProvider('bunny')!
const zone=(Id:number)=>({Id,Name:'zone-'+Id,MonthlyBandwidthUsed:1048576,MonthlyBandwidthLimit:1073741824,MonthlyCharges:1,PriceOverride:0.001,AccessKey:'private'})
const sample={TotalBandwidthUsed:100,TotalRequestsServed:5,TotalOriginTraffic:0,AverageOriginResponseTime:19,CacheHitRate:95,
  BandwidthUsedChart:{[day+'T00:00:00Z']:100},RequestsServedChart:{[day+'T00:00:00Z']:5},Error5xxChart:{[day]:0}}
const billing={Balance:-2.15,AvailableBalance:4,CouponBalance:6.15,ThisMonthCharges:12.34,MonthlyChargesAiGateway:0,AutomaticRechargeEnabled:false,
  MonthlyAiGatewayInputTokens:{Usage:0.369,TotalUnits:90,MeasuringUnit:'Tokens'},MonthlyDBReads:{Usage:0,TotalUnits:3,MeasuringUnit:'GB'},
  BillingRecords:[{Id:1,Type:3,Amount:-12.34,InvoiceAvailable:true,Timestamp:'2026-12-01T00:02:03Z',DocumentDownloadUrl:'private'},
    {Id:2,Type:2,Amount:30,Timestamp:'2026-11-25T00:00:00Z'}]}
type Mock=(u:URL)=>unknown
const response=(mock:Mock):typeof fetch=>async (input,init)=>{
  assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual');assert.equal(new Headers(init?.headers).get('accesskey'),'fixture')
  const u=new URL(String(input));assert.equal(u.origin,'https://api.bunny.net')
  const data=mock(u);return data instanceof Response?data:Response.json(data)
}
const fixture:Mock=u=>{
  if(u.pathname==='/statistics')return sample
  if(u.pathname==='/billing')return billing
  if(u.pathname==='/billing/summary')return [{PullZoneId:119,MonthlyUsage:1.75,MonthlyBandwidthUsed:750}]
  if(u.pathname==='/billing/payment-requests')return [{Id:30,Amount:12,TaxedAmount:14,Paid:false,DateGenerated:'2026-11-29T00:00:00Z'}]
  throw Error('unexpected')
}
test('bunny keeps current account charges, payment and invoice postings, native units and zone summary independent',async()=>{
  const p=await collectBunnyAccountReports(manifest,credentials,at,{fetcher:response(fixture)})
  assert.equal(p.error,undefined)
  const point=(k:string)=>p.observations.find(x=>x.metricId==='bunny.'+k)
  assert.deepEqual([point('monthly_reported_charges')?.value,point('monthly_reported_charges')?.currency,point('monthly_reported_charges')?.coverage],['12.34','USD','account'])
  assert.equal(point('account_balance')?.value,'-2.15');assert.equal(point('monthly_database_rows_read'),undefined)
  assert.equal(point('monthly_ai_gateway_input_tokens')?.value,'90')
  assert.equal(point('daily_median_origin_response_ms')?.value,'19')
  assert.equal(point('monthly_usage_record_amount')?.value,'-12.34');assert.equal(point('monthly_usage_record_amount')?.periodStart,undefined)
  assert.equal(point('monthly_usage_record_amount')?.reportedDate,'2026-12-01')
  assert.equal(point('payment_record_amount')?.value,'30')
  assert.equal(point('automatic_recharge_enabled')?.value,'0')
  assert.equal(point('monthly_pull_zone_credit_usage')?.resourceId,'pull-zone/119')
  assert.equal(point('pending_payment_request_taxed_amount')?.value,'14')
  assert.ok(p.observations.filter(p=>p.metricId.includes('monthly_')).every(p=>p.periodStart===undefined && p.periodEnd===undefined))
  assert.ok(!JSON.stringify(p).includes('private'))
})
test('bunny isolates inaccessible zones and inventory while preserving zero and lossless account evidence',async()=>{
  const p=await collectBunnyPage(manifest,credentials,at,response(u=>u.pathname==='/pullzone'?new Response(null,{status:403}):
    u.pathname==='/billing'?new Response('{"ThisMonthCharges":0,"Balance":9007199254740993.01,"BillingRecords":[],"MonthlyMcCpu":{"TotalUnits":0.25,"MeasuringUnit":"Block-seconds"}}',{headers:{'Content-Type':'application/json'}}):fixture(u)))
  assert.equal(p.error,'unauthorized')
  assert.equal(p.observations.find(p=>p.metricId==='bunny.account_balance')?.value,'9007199254740993.01')
  assert.equal(p.observations.find(p=>p.metricId==='bunny.monthly_reported_charges')?.value,'0')
  assert.ok(p.observations.some(p=>p.resourceId==='component/MonthlyMcCpu/unit/block-seconds' && p.value==='0.25'))
  assert.ok(!p.refreshResourceMetrics?.some(s=>s.metricIds.includes('bunny.coupon_balance')))
  const zones=await collectBunnyResourcePage(manifest,credentials,['pull-zone/3','pull-zone/4'],at,{fetcher:response(u=>
    u.searchParams.get('pullZone')==='3'?new Response(null,{status:429,headers:{'Retry-After':'60'}}):sample)})
  assert.equal(zones.error,'rate_limited');assert.ok(zones.retryAt)
  assert.ok(zones.observations.every(p=>p.resourceId==='pull-zone/4'))
  assert.ok(!zones.refreshResourceMetrics?.some(s=>s.resourceId==='pull-zone/3'))
})
test('an unrelated billing body or contradictory money currency cannot clear or replace valid source scopes',async()=>{
  for(const bad of [{unrelated:true},{...billing,Currency:'EUR'},...[{isTruncated:true},{next_page_token:'another'},
    {success:false},{meta:{incomplete:true}},{pagination:{hasMore:true}}].map(marker=>({...billing,...marker}))]){
    const page=await collectBunnyAccountReports(manifest,credentials,at,{fetcher:response(u=>u.pathname==='/billing'?bad:fixture(u))})
    const sources=page.sources?.filter(s=>s.id.startsWith('bunny-billing')) ?? []
    assert.ok(sources.length===3 && sources.every(s=>s.error==='invalid_response'))
    assert.ok(!page.refreshResourceMetrics?.some(s=>s.metricIds.some(id=>id.includes('component')||id.includes('record_amount')||id.includes('account_balance'))))
  }
})
test('bunny retains an explicit unlimited zone without interpreting the zero setting as a finite capacity',async()=>{
  const page=await listBunnyResources(manifest,credentials,at,response(()=>({CurrentPage:1,TotalItems:2,HasMoreItems:false,
    Items:[{...zone(3),MonthlyBandwidthLimit:0,OptimizerPricing:4.95},zone(4)]})))
  const limits=page.observations.filter(p=>p.metricId==='bunny.monthly_pull_zone_bandwidth_limit_bytes')
  assert.deepEqual(limits.map(p=>[p.resourceId,p.value]),[['pull-zone/4','1073741824']])
  assert.deepEqual(page.observations.filter(p=>p.metricId==='bunny.monthly_pull_zone_bandwidth_unlimited').map(p=>p.value),['1','0'])
  assert.equal(page.observations.find(p=>p.metricId==='bunny.pull_zone_optimizer_monthly_price')?.value,'4.95')
  assert.ok(page.refreshResourceMetrics?.some(s=>s.resourceId==='pull-zone/3' && s.metricIds.includes('bunny.monthly_pull_zone_bandwidth_limit_bytes')))
  await assert.rejects(listBunnyResources(manifest,credentials,at,response(()=>new Response(null,{status:403}))),
    (e:any)=>e?.code==='unauthorized' && e.sources?.[0]?.id==='bunny-pull-zones')
})
test('bunny positive-page inventory checks total/terminal evidence and retains only zone identity and metrics',async()=>{
  const get=(CurrentPage:number,Items:unknown[],TotalItems:number,HasMoreItems:boolean)=>({CurrentPage,Items,TotalItems,HasMoreItems})
  const fetcher=response(u=>{
    assert.equal(u.pathname,'/pullzone');assert.equal(u.searchParams.get('perPage'),'5');assert.equal(u.searchParams.get('includeCertificate'),'false')
    return Number(u.searchParams.get('page'))===1?get(1,[1,2,3,4,5].map(zone),6,true):get(2,[zone(6)],6,false)
  })
  const first=await listBunnyResources(manifest,credentials,at,fetcher)
  const second=await listBunnyResources(manifest,credentials,at,fetcher,first.nextCursor)
  assert.equal(first.resources.length,5);assert.equal(second.resources[0]?.id,'pull-zone/6');assert.equal(second.nextCursor,undefined)
  assert.ok(!JSON.stringify(first).includes('private'))
  const unnamed=await listBunnyResources(manifest,credentials,at,response(()=>get(1,[{...zone(9),Name:null}],1,false)))
  assert.deepEqual(unnamed.resources,[{id:'pull-zone/9',name:'9'}])
  for(const body of [get(1,[zone(1)],20,false),get(1,[zone(1),zone(1)],2,false),{...get(1,[],0,false),error:'incomplete'},[zone(1)]]){
    await assert.rejects(listBunnyResources(manifest,credentials,at,response(()=>body)),{code:'invalid_response'})
  }
})
test('bunny rejects truncated/suspicious reports and retains independent billing sources',async()=>{
  for(const bad of [{...sample,CacheHitRate:101},{...sample,Error5xxChart:{[day]:1,[day+'T00:00:00Z']:1}},
    {...sample,BandwidthUsedChart:{[day]:10}}, {...sample,has_more:true},Response.json(sample,{status:206})]){
    const page=await collectBunnyAccountReports(manifest,credentials,at,{fetcher:response(u=>u.pathname==='/statistics'?bad:fixture(u))})
    assert.ok(!page.observations.some(p=>p.metricId==='bunny.daily_bandwidth_bytes'))
    assert.ok(page.observations.some(p=>p.metricId==='bunny.monthly_reported_charges'))
  }
  const dup=await collectBunnyAccountReports(manifest,credentials,at,{fetcher:response(u=>u.pathname==='/billing'?
    {...billing,BillingRecords:[billing.BillingRecords[0],billing.BillingRecords[0]]}:fixture(u))})
  assert.ok(dup.observations.some(p=>p.metricId==='bunny.monthly_reported_charges'))
  assert.ok(!dup.observations.some(p=>p.metricId==='bunny.monthly_usage_record_amount'))
  const paid=await collectBunnyAccountReports(manifest,credentials,at,{fetcher:response(u=>u.pathname==='/billing/payment-requests'?
    [{Id:30,Amount:12,Paid:false,DateGenerated:'2026-11-29T00:00:00Z',DatePaid:'2026-11-30T00:00:00Z'}]:fixture(u))})
  assert.equal(paid.sources?.find(s=>s.id==='bunny-payment-requests')?.error,'invalid_response')
  assert.ok(!paid.refreshResourceMetrics?.some(s=>s.resourceId==='payment-request'))
  assert.ok(paid.observations.some(p=>p.metricId==='bunny.monthly_reported_charges'))
})
test('bunny historical zone statistics always request exactly one closed day, with no current billing reads',async()=>{
  const p=await collectBunnyResourcePage(manifest,credentials,['pull-zone/7'],at,{date:day,fetcher:response(u=>{
    assert.equal(u.pathname,'/statistics');assert.equal(u.searchParams.get('pullZone'),'7');assert.equal(u.searchParams.get('dateFrom'),day+'T00:00:00.000Z')
    assert.equal(u.searchParams.get('dateTo'),day+'T23:59:59.999Z');return sample
  })})
  assert.equal(p.error,undefined);assert.ok(p.observations.every(v=>v.resourceId==='pull-zone/7'&&v.coverage==='resource'))
  assert.equal(p.observations[0]?.observedAt,at)
})
test('bunny sends only fixed GETs and rejects credentials on other routes',()=>{
  for(const path of ['/apikey','/billing/payment-request-invoice/9/pdf','/pullzone?page=0','/statistics?pullZone=1&bogus=1']) {
    assert.throws(()=>createProviderHttp(manifest,{path,auth:'accesskey'},credentials,()=>assert.fail()),{code:'invalid_manifest'})
  }
})
