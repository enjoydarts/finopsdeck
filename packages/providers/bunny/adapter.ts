import {decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,type ResourceMetricRefresh,type Unit} from '../../plugin-sdk/src/index.ts'
import {bunnyDailyPath,bunnyZoneId} from '../../plugin-sdk/src/bunny.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {bunnyBillingFields,bunnyDailyChartFields,bunnyNestedBillingFields} from '../src/platform-metrics.ts'

export function invalid():never { throw new ProviderError('invalid_response') }
export function checked(value:unknown,paged=false) {
  const row=object(value)
  for(const [key,value] of Object.entries(row)) {
    const name=key.toLowerCase().replace(/_/g,'')
    if (['error','errors','errorkey','message','partial','ispartial','truncated','istruncated','incomplete','isincomplete','next',
      'nextcursor','nextpagetoken','nextpage','nextpageurl','hasmore','hasnextpage','continuation','continuationtoken'].includes(name) &&
        value!=null && value!==false && value!=='' && !(Array.isArray(value) && !value.length)) invalid()
    if (['success','issuccess','complete','iscomplete'].includes(name) && value!==true) invalid()
    if (name==='hasmoreitems' && !paged && value!==false) invalid()
    if (['pageinfo','pagination','paging'].includes(name)) invalid()
    if (['meta','links'].includes(name) && value!=null) checked(value)
    if (['currency','currencycode','billingcurrency'].includes(name) && value!=='USD') invalid()
  }
  return row
}
export function numberValue(input:unknown,integer=false,allowNegative=false):string {
  if (!(input instanceof JsonNumber)) return invalid()
  const value=decimal(input,integer)
  if (!allowNegative && value.startsWith('-')) return invalid()
  return value
}
export function idValue(value:unknown) {
  const id=numberValue(value,true)
  return bunnyZoneId(id)?id:invalid()
}
function chartValue(value:unknown,start:string,end:string):string|undefined {
  const buckets=Object.entries(checked(value))
  if (!buckets.length) return undefined
  let total=0n
  const seen=new Set<string>()
  for (const [key,raw] of buckets) {
    const at=instant(/^\d{4}-\d\d-\d\d$/.test(key)?key+'T00:00:00Z':key)
    if (at<start || at>=end || seen.has(at)) invalid()
    seen.add(at)
    total+=BigInt(numberValue(raw,true))
  }
  return total.toString()
}
export const bunnyStatistics:Adapter={
  path:bunnyDailyPath,auth:'accesskey',window:'previous_utc_day_inclusive',history:'day',source:'bunny-daily-statistics',
  decode(payload,ctx) {
    const row=checked(payload),period=previousUtcDay(ctx.asOf)
    const points:RawMetric[]=[]
    for(const [field,id,chart] of [['TotalBandwidthUsed','daily_bandwidth_bytes','BandwidthUsedChart'],['TotalRequestsServed','daily_requests_served','RequestsServedChart'],
      ['TotalOriginTraffic','daily_origin_traffic_bytes','OriginTrafficChart']] as const) {
      if (field==='TotalOriginTraffic' && row[field]==null) continue
      const total=numberValue(row[field],true)
      const sum=row[chart]==null ? undefined:chartValue(row[chart],period.periodStart,period.periodEnd)
      if (sum!==undefined && sum!==total) invalid()
      points.push([id,total,period])
    }
    if (row.AverageOriginResponseTime!=null) points.push(['daily_median_origin_response_ms',numberValue(row.AverageOriginResponseTime,true),period])
    if (row.CacheHitRate!=null) {
      const rate=numberValue(row.CacheHitRate)
      if (Number(rate)>100) invalid()
      points.push(['daily_cache_hit_rate',rate,period])
    }
    for(const [field,id] of bunnyDailyChartFields) {
      if (row[field]==null) continue
      const sum=chartValue(row[field],period.periodStart,period.periodEnd)
      if (sum!==undefined) points.push([id,sum,period])
    }
    return points
  }
}

const priceFields=[['OptimizerMonthlyPrice','optimizer_monthly_price_per_zone'],['DrmBaseMonthlyPrice','drm_monthly_price_per_library'],
  ['DrmCostPerLicense','drm_price_per_license']] as const
export const bunnyBilling:Adapter={
  path:'/billing',auth:'accesskey',source:'bunny-billing',
  decode(payload) {
    const row=checked(payload)
    const points:RawMetric[]=[]
    for(const [field,metric,unit] of bunnyBillingFields) {
      if (row[field]==null) continue
      const id=field==='ThisMonthCharges'?'monthly_reported_charges':metric
      const value=numberValue(row[field],unit!=='money',unit==='money')
      points.push([id,value,unit==='money'?{currency:'USD'}:{}])
    }
    for(const [field,id] of priceFields) {
      if (row[field]!=null) points.push([id,numberValue(row[field]),{currency:'USD'}])
    }
    if (row.AutomaticRechargeEnabled!=null) {
      if (typeof row.AutomaticRechargeEnabled!=='boolean') invalid()
      points.push(['automatic_recharge_enabled',row.AutomaticRechargeEnabled?'1':'0'])
    }
    return points
  }
}

const componentFields = ['MonthlyMcCpu','MonthlyMcMemory','MonthlyMcIp','MonthlyMcIngressTraffic','MonthlyMcEgressTraffic','MonthlyMcVolumes',
  'MonthlyDBWrites','MonthlyDBReads','MonthlyDBStorage','MonthlyDBReplica','MonthlyAiGatewayInputTokens','MonthlyAiGatewayOutputTokens',
  'MonthlyAiGatewayCachedTokens','MonthlyAiGatewayOtherCharges'] as const
const units = new Map<string,Unit>([['rows','rows'],['tokens','tokens'],['requests','requests'],['bytes','bytes'],['gb','gigabytes'],
  ['seconds','seconds'],['minutes','minutes'],['hours','hours'],['block-seconds','units']])
export function billingComponents(payload:unknown):RawMetric[] {
  const row=checked(payload),points:RawMetric[]=[]
  if (!componentFields.some(field=>Object.hasOwn(row,field))) invalid()
  for (const field of componentFields) {
    if (row[field]==null) continue
    const item=checked(row[field]),resourceId='component/'+field
    if (item.Usage!=null) points.push(['monthly_component_usage_charge',numberValue(item.Usage,false,true),{currency:'USD',resourceId}])
    if (item.TotalUnits==null || typeof item.MeasuringUnit!=='string') continue
    const nativeUnit=item.MeasuringUnit.toLowerCase(),unit=units.get(nativeUnit)
    if (!unit) continue
    const amount=numberValue(item.TotalUnits,['rows','tokens','requests','bytes'].includes(unit))
    points.push(['monthly_component_quantity',amount,{unit,resourceId:resourceId+'/unit/'+(unit==='units'?nativeUnit:unit)}])
    const target=bunnyNestedBillingFields.find(([f,,expected])=>f===field && expected===unit)
    if (target) points.push([target[1],amount])
  }
  return points
}

export function balanceRefresh(payload:unknown):ResourceMetricRefresh[] {
  const row=checked(payload)
  const metricIds=[...bunnyBillingFields,...priceFields].filter(([field])=>Object.hasOwn(row,field))
    .map(([field,id])=>'bunny.'+(field==='ThisMonthCharges'?'monthly_reported_charges':id))
  if (Object.hasOwn(row,'AutomaticRechargeEnabled')) metricIds.push('bunny.automatic_recharge_enabled')
  return [{resourceId:'account',metricIds}]
}
export function componentRefresh(payload:unknown):ResourceMetricRefresh[] {
  const row=checked(payload),refresh:ResourceMetricRefresh[]=[]
  for(const field of componentFields) {
    if (!Object.hasOwn(row,field)) continue
    const item=row[field]==null?null:checked(row[field])
    if (!item || Object.hasOwn(item,'Usage')) refresh.push({resourceId:'component/'+field,metricIds:['bunny.monthly_component_usage_charge']})
    if (item && !Object.hasOwn(item,'MeasuringUnit') && !Object.hasOwn(item,'TotalUnits')) continue
    refresh.push({resourceId:'component/'+field+'/unit',descendants:true,metricIds:['bunny.monthly_component_quantity']})
    const target=bunnyNestedBillingFields.find(([key])=>field===key)
    if(target) refresh.push({resourceId:'account',metricIds:['bunny.'+target[1]]})
  }
  return refresh
}

const recordMetrics=['payment_record_amount','payment_record_amount','payment_record_amount','monthly_usage_record_amount',
  'refund_record_amount','coupon_record_amount','payment_record_amount','affiliate_record_amount']
export function billingRecords(payload:unknown,ctx:ReadContext):RawMetric[] {
  const {BillingRecords:records}=checked(payload)
  if (!Array.isArray(records)) return invalid()
  const seen=new Set<string>(),points:RawMetric[]=[]
  for(const entry of records) {
    const row=checked(entry),id=idValue(row.Id),type=numberValue(row.Type,true),metric=recordMetrics[Number(type)]
    const at=instant(row.Timestamp)
    if (!metric || at>ctx.asOf || seen.has(id)) invalid()
    seen.add(id)
    const details={resourceId:'billing-record/'+type+'/'+id,reportedDate:at.slice(0,10),providerUpdatedAt:at}
    points.push([metric,numberValue(row.Amount,false,true),{...details,currency:'USD'}])
    if (type==='3' && row.InvoiceAvailable!=null) {
      if (typeof row.InvoiceAvailable!=='boolean') invalid()
      points.push(['usage_invoice_available',row.InvoiceAvailable?'1':'0',details])
    }
  }
  return points
}
export function zoneSummary(payload:unknown):RawMetric[] {
  if (!Array.isArray(payload)) return invalid()
  const seen=new Set<string>()
  return payload.flatMap((entry):RawMetric[]=>{
    const row=checked(entry),id=idValue(row.PullZoneId)
    if (seen.has(id)) invalid()
    seen.add(id)
    const details={resourceId:'pull-zone/'+id}
    return [['monthly_pull_zone_credit_usage',numberValue(row.MonthlyUsage),details],
      ['monthly_pull_zone_summary_bandwidth_bytes',numberValue(row.MonthlyBandwidthUsed,true),details]]
  })
}

export function paymentRequests(payload:unknown,ctx:ReadContext):RawMetric[] {
  if (!Array.isArray(payload)) return invalid()
  const seen=new Set<string>()
  return payload.flatMap((entry):RawMetric[]=>{
    const row=checked(entry),id=idValue(row.Id),created=instant(row.DateGenerated)
    if (seen.has(id) || row.Paid!==false || row.DatePaid!=null || created>ctx.asOf) invalid()
    seen.add(id)
    const details={resourceId:'payment-request/'+id,currency:'USD',providerUpdatedAt:created}
    const points:RawMetric[]=[['pending_payment_request_amount',numberValue(row.Amount,false,true),details]]
    if (row.TaxedAmount!=null) points.push(['pending_payment_request_taxed_amount',numberValue(row.TaxedAmount,false,true),details])
    return points
  })
}
