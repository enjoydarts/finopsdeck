import {currency,decimal,instant,object,previousUtcMonth,ProviderError,utcCalendarMonth} from '../../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext,SupplementalAdapter} from '../../src/collectors.ts'

function gitlab(row:Record<string,unknown>):RawMetric[] {
  if (row.kind!=='group' || row.parent_id!==null) throw new ProviderError('invalid_response')
  const metrics:RawMetric[]=[]
  for (const [field,metric] of [['seats_in_use','used_seats'],['max_seats_used','peak_seats'],['billable_members_count','billable_members']] as const) {
    if (row[field]!=null) metrics.push([metric,row[field]])
  }
  if (row.ci_minutes_usage!=null) {
    const usage=object(row.ci_minutes_usage)
    metrics.push(['compute_minutes',usage.total_minutes_used],['monthly_compute_minutes',usage.monthly_minutes_used],
      ['purchased_compute_minutes',usage.purchased_minutes_used])
  }
  if (!metrics.length) throw new ProviderError('unauthorized')
  return metrics
}

function invoiceTime(raw:unknown) {
  return instant(typeof raw==='string' && /^\d{4}-\d{2}-\d{2}$/.test(raw)?raw+'T00:00:00Z':raw)
}
function invoices(data:Record<string,unknown>,ctx:ReadContext,history:boolean):RawMetric[] {
  if (!Array.isArray(data.data) || data.data.length>(history?100:1)) throw new ProviderError('invalid_response')
  if (history && object(data.meta).next_cursor) throw new ProviderError('invalid_response')
  const month=previousUtcMonth(ctx.asOf)
  const seen=new Set<string>()
  return data.data.map((item):RawMetric=>{
    const row=object(item)
    if (typeof row.invoice_id!=='string' || !/^[0-9]{1,60}$/.test(row.invoice_id) || seen.has(row.invoice_id)) throw new ProviderError('invalid_response')
    seen.add(row.invoice_id)
    const start=invoiceTime(row.billing_start_date),end=invoiceTime(row.billing_end_date)
    const window=utcCalendarMonth(start)
    const lastDate=new Date(Date.parse(window.periodEnd)-1).toISOString().slice(0,10)
    if (end<=start || (history && (start<month.periodStart || start>=month.periodEnd))) throw new ProviderError('invalid_response')
    const isCalendarMonth=start===window.periodStart && (end===window.periodEnd || end.slice(0,10)===lastDate)
    const amount=decimal(row.monthly_transaction_amount)
    return ['invoiced_amount',amount,{...(isCalendarMonth ? window : {periodStart:start,periodEnd:end}),resourceId:'invoice/'+row.invoice_id,
      coverage:'account',currency:currency(row.currency_code),providerUpdatedAt:invoiceTime(row.invoice_posted_on),costEvidence:{billedCost:amount}}]
  })
}
export const nextSaasAdapters:readonly (readonly [string,Adapter])[]=[
  ['cloudconvert',{path:'/v2/users/me',auth:'bearer',decode:row=>[['remaining_credits',decimal(object(row.data).credits,true)]]}],
  ['pdfco',{path:'/v1/account/credit/balance',auth:'x-api-key',decode:row=>[['remaining_credits',decimal(row.remainingCredits,true)]]}],
  ['pdfshift',{path:'/v3/credits/usage',auth:'x-api-key',decode(data){
    if (data.success===false) throw new ProviderError('invalid_response')
    const row=object(data.credits)
    return [['used_credits',decimal(row.used,true)],['base_allowance',decimal(row.base,true)],['effective_limit',decimal(row.total,true)],
      ['remaining_credits',decimal(row.remaining,true)]]
  }}],
  ['convertapi',{path:'/user',auth:'bearer',decode:row=>[['used_conversions',row.ConversionsConsumed],['included_conversions',row.ConversionsTotal]]}],
  ['bannerbear',{path:'/v2/account',auth:'bearer',decode:(row,ctx)=>{
    const window=utcCalendarMonth(ctx.asOf)
    return [['used_credits',decimal(row.api_usage,true),window],['credit_limit',decimal(row.api_quota,true),window]]
  }}],
  ['gitlab',{path:'/api/v4/namespaces/{organizationId}',auth:'bearer',decode:gitlab}],
  ['fastly',{path:'/billing/v3/invoices?limit=1',auth:'fastly',decode:(data,ctx)=>invoices(data,ctx,false)}]
]
export const nextSaasSupplementalAdapters:readonly (readonly [string,readonly SupplementalAdapter[]])[]=[
  ['fastly',[{path:'/billing/v3/invoices?limit=100',window:'previous_month_billing_dates',history:'month',snapshot:false,auth:'fastly',decode:(data,ctx)=>invoices(data,ctx,true)}]]
]
