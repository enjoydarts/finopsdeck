import assert from 'node:assert/strict'
import test from 'node:test'
import { collectProviderHistory, collectProviderPage } from '../src/index.ts'

const key = {apiKey:'fixture-only'}
const now = '2026-12-01T08:00:00.000Z'
const start = '2026-11-01T00:00:00.000Z'
const closed = {startAt:start,endAt:'2026-11-30T23:59:59.999Z'}
const active = {startAt:'2026-12-01T00:00:00Z',endAt:'2026-12-31T23:59:59.999Z'}
const service = {quantity:2.125,baseAmountUsd:0.125,baseUnitPriceUsd:0.0588235,amountAfterVolumeDiscountUsd:0,
  priceTiers:[{quantityAbove:0,discountPercent:100,tierQuantity:2.125,unitPriceUsd:0,priceUsd:0}]}
const summary = {usageCycle:closed,monthlyServiceUsage:{ACTOR_COMPUTE_UNITS:service},
  dailyServiceUsages:[{date:'2026-11-30T00:00:00Z',totalUsageCreditsUsd:0,serviceUsage:{ACTOR_COMPUTE_UNITS:service}}],
  totalUsageCreditsUsdBeforeVolumeDiscount:0.125,totalUsageCreditsUsdAfterVolumeDiscount:0}
const limits = {monthlyUsageCycle:active,current:{monthlyUsageUsd:0,monthlyActorComputeUnits:1.2345,actorMemoryGbytes:0},
  limits:{maxMonthlyUsageUsd:30,maxMonthlyActorComputeUnits:5,maxActorMemoryGbytes:2.5,dataRetentionDays:30}}
const plan = {id:'fixture-account',email:'private@example.invalid',proxy:{password:'should-never-leave-response'},
  plan:{id:'EXAMPLE',isEnabled:true,monthlyUsageCreditsUsd:5,monthlyBasePriceUsd:10,usageDiscountPercent:0}}
type Inputs = {limits?:unknown;summary?:unknown;plan?:unknown}
function mock(inputs:Inputs={},paths:string[]=[]):typeof fetch {
  return async(input,init)=>{
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.apify.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-only')
    const path = url.pathname+url.search
    paths.push(path)
    const reports:Record<string,unknown> = {
      '/v2/users/me/limits':inputs.limits ?? {data:limits},'/v2/users/me':inputs.plan ?? {data:plan},
      '/v2/users/me/usage/monthly?date=2026-11-30':inputs.summary ?? {data:summary}
    }
    assert.ok(Object.hasOwn(reports,path),path)
    const response=reports[path]
    return response instanceof Response ? response : Response.json(response)
  }
}
const snapshot=(inputs:Inputs={})=>collectProviderPage('apify',key,now,undefined,mock(inputs))
const history=(data:unknown,paths:string[]=[])=>collectProviderHistory('apify',key,'2026-11-30',now,mock({summary:{data}},paths))
const byId=(page:Awaited<ReturnType<typeof snapshot>>,key:string)=>page.observations.filter(row=>row.metricId==='apify.'+key)

test('Apify independently preserves the selected day, its returned cycle, and currently active limits on rollover',async()=>{
  const result=await snapshot()
  assert.equal(result.error,undefined)
  assert.deepEqual(result.sources?.map(s=>s.id).sort(),['apify-account-limits','apify-account-plan','apify-monthly-usage'])
  const account=byId(result,'daily_usage_cost')[0]!
  assert.deepEqual([account.value,account.currency,account.kind,account.periodEnd],['0','USD','cost','2026-12-01T00:00:00.000Z'])
  assert.deepEqual([byId(result,'monthly_usage_cost')[0]?.kind,byId(result,'monthly_usage_cost')[0]?.periodEnd],['gauge','2027-01-01T00:00:00.000Z'])
  assert.deepEqual([byId(result,'compute_units_used')[0]?.unit,byId(result,'actor_memory_gb_limit')[0]?.unit,byId(result,'retention_days')[0]?.unit],
    ['compute_units','gigabytes','days'])
  assert.equal(byId(result,'actor_memory_gb_used')[0]?.periodStart,undefined)
  assert.equal(byId(result,'monthly_usage_limit')[0]?.value,'30')
  assert.equal(byId(result,'cycle_usage_before_discount')[0]?.periodStart,start)
  assert.equal(byId(result,'cycle_usage_after_discount')[0]?.value,'0')
  for (const period of ['daily','cycle']) {
    const qty=byId(result,period+'_service_quantity')[0]!
    assert.deepEqual([qty.value,qty.unit,qty.resourceId],['2.125','compute_units','service/ACTOR_COMPUTE_UNITS'])
    assert.equal(byId(result,period+'_service_base_cost')[0]?.value,'0.125')
    assert.equal(byId(result,period+'_service_unit_price')[0]?.unit,'money_per_unit')
    assert.equal(byId(result,period+'_service_cost')[0]?.kind,'gauge')
    assert.equal(byId(result,period+'_tier_discount')[0]?.value,'100')
    assert.equal(byId(result,period+'_tier_price')[0]?.value,'0')
  }
  assert.deepEqual([byId(result,'plan_base_price')[0]?.value,byId(result,'plan_included_usage')[0]?.value,
    byId(result,'plan_usage_discount')[0]?.value],['10','5','0'])
  assert.doesNotMatch(JSON.stringify(result),/private@example|should-never|fixture-account/)
})

test('Apify day imports skip cycle totals and current account or plan reads',async()=>{
  const paths:string[]=[]
  const imported=await history(summary,paths)
  assert.deepEqual(paths,['/v2/users/me/usage/monthly?date=2026-11-30'])
  assert.ok(imported.observations.length>1)
  assert.ok(imported.observations.every(row=>row.metricId.startsWith('apify.daily_') && row.observedAt===now))
  const empty=await history({...summary,dailyServiceUsages:[]})
  assert.deepEqual(empty.observations,[])
  assert.equal(empty.sources?.[0]?.status,'no_data')
})

test('Apify keeps optional plan denial independent and omits unavailable fields',async()=>{
  const result=await snapshot({plan:new Response(null,{status:403})})
  assert.equal(result.error,undefined)
  assert.equal(result.sources?.find(s=>s.id==='apify-account-plan')?.error,'unauthorized')
  assert.ok(result.refreshMetricIds?.includes('apify.monthly_usage_cost'))
  assert.ok(!result.refreshMetricIds?.includes('apify.plan_base_price'))
  assert.ok(!result.observations.some(row=>row.metricId.startsWith('apify.plan_')))
  const disabled=await snapshot({plan:{data:{...plan,plan:{...plan.plan,isEnabled:false}}}})
  assert.equal(byId(disabled,'plan_base_price').length,0)
  const only=await history({...summary,dailyServiceUsages:[{date:'2026-11-30T00:00:00Z',serviceUsage:{UNKNOWN:{quantity:'0.2',baseAmountUsd:0}}}]})
  assert.equal(byId(only,'daily_usage_cost').length,0)
  assert.equal(byId(only,'daily_service_cost').length,0)
  assert.equal(byId(only,'daily_service_base_cost')[0]?.value,'0')
  assert.equal(byId(only,'daily_service_quantity')[0]?.unit,'units')
})

test('Apify rejects wrong cycles, inconsistent day rows, malformed monetary or tier values, and mismatched limits',async()=>{
  const orig=summary.dailyServiceUsages[0]!
  for(const data of [
    {...summary,usageCycle:active},{...summary,usageCycle:{...closed,endAt:'2026-11-30T12:00:00Z'}},
    {...summary,dailyServiceUsages:[orig,orig]},{...summary,dailyServiceUsages:[{...orig,date:'2026-11-30T00:01:00Z'}]},
    {...summary,dailyServiceUsages:[{...orig,totalUsageCreditsUsd:'oops'}]},
    {...summary,dailyServiceUsages:[{...orig,serviceUsage:{X:{...service,quantity:-1}}}]},
    {...summary,dailyServiceUsages:[{...orig,serviceUsage:{X:{...service,priceTiers:[...service.priceTiers,...service.priceTiers]}}}]}
  ]) await assert.rejects(history(data),{code:'invalid_response'})
  const result=await snapshot({limits:{data:{...limits,monthlyUsageCycle:closed}}})
  assert.equal(result.error,'invalid_response')
  assert.ok(!result.observations.some(row=>row.metricId==='apify.monthly_usage_cost'))
  assert.ok(result.observations.some(row=>row.metricId==='apify.daily_usage_cost'))
})

test('Apify preserves exact service prices and stable dimensions across adjacent tiers',async()=>{
  const unitName='Usage/extra'
  const precise='0.000000000000000000001'
  const usageItem={quantity:'0.125',baseAmountUsd:precise,baseUnitPriceUsd:precise,
    priceTiers:[{quantityAbove:0,discountPercent:0,tierQuantity:0.1,unitPriceUsd:precise,priceUsd:precise},
      {quantityAbove:'0.1',discountPercent:'50.125',tierQuantity:'0.025',unitPriceUsd:0,priceUsd:0}]}
  const data={...summary,dailyServiceUsages:[{date:'2026-11-30T00:00:00Z',totalUsageCreditsUsd:0,
    serviceUsage:{[unitName]:usageItem,DATA_TRANSFER_INTERNAL_GBYTES:{quantity:'1.625'},
      REQUEST_QUEUE_WRITES:{quantity:0}}}]}
  const report=await history(data)
  assert.equal(byId(report,'daily_service_unit_price')[0]?.value,precise)
  assert.deepEqual(byId(report,'daily_tier_discount').map(p=>[p.resourceId,p.value]),[
    ['service/Usage%2Fextra/tier/0','0'],['service/Usage%2Fextra/tier/0.1','50.125']])
  assert.deepEqual(byId(report,'daily_service_quantity').map(p=>[p.value,p.unit]),[['0.125','units'],['1.625','gigabytes'],['0','count']])
  const invalid=await snapshot({plan:{data:{...plan,plan:{...plan.plan,usageDiscountPercent:'100.000001'}}}})
  assert.equal(invalid.error,'invalid_response')
})

test('Apify keeps independent sources on throttle and rejects partial bodies as financial evidence',async()=>{
  const throttled=await snapshot({limits:new Response(null,{status:429,headers:{'Retry-After':'12'}})})
  assert.equal(throttled.error,'rate_limited')
  assert.ok(throttled.retryAt)
  assert.equal(byId(throttled,'daily_usage_cost').length,1)
  const partial=await snapshot({summary:Response.json({data:summary},{status:206})})
  assert.equal(partial.error,'invalid_response')
  assert.equal(byId(partial,'daily_usage_cost').length,0)
  assert.equal(byId(partial,'monthly_usage_cost').length,1)
})

test('Apify validates provided plan enablement and discards a profile without permission',async()=>{
  const malformed=await snapshot({plan:{data:{...plan,plan:{...plan.plan,isEnabled:'false'}}}})
  assert.equal(malformed.error,'invalid_response')
  assert.ok(!malformed.refreshMetricIds?.includes('apify.plan_included_usage'))
  assert.equal(byId(malformed,'daily_usage_cost').length,1)
  await assert.rejects(snapshot({limits:new Response(null,{status:403}),summary:new Response(null,{status:403}),
    plan:new Response(null,{status:403})}),{code:'unauthorized'})
})
