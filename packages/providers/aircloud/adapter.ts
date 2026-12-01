import {aircloudChargeback} from './chargeback.ts'
import {combineDecimals,currency,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,utcCalendarMonth} from '../../plugin-sdk/src/index.ts'
import {aircloudRoutes as routes,aircloudPageBudgets,aircloudPageSize} from '../../plugin-sdk/src/aircloud.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {dimensionId,nonnegative} from '../src/usage-quantities.ts'

const accountId:NonNullable<Adapter['resourceId']> = c=>'account/'+c.billingAccountUuid!.toLowerCase()
const account = {auth:'bearer',resourceId:accountId} as const
const completeAccount = {coverage:'account',completeness:'complete'} as const
function invalid():never {throw new ProviderError('invalid_response')}
function uuid(value:unknown) {
  if (typeof value!=='string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) return invalid()
  return value.toLowerCase()
}
function checkAccount(value:unknown,ctx:ReadContext) {
  if ('account/'+uuid(value)!==ctx.resourceId) invalid()
}
function scoped(row:Record<string,unknown>,ctx:ReadContext) {
  // Daily usage and forecast are scoped in the path. Also verify any returned account field.
  if ('account_id' in row) checkAccount(row.account_id,ctx)
}
function count(value:unknown) {
  if (!(value instanceof JsonNumber)) return invalid()
  return decimal(value,true)
}
function exactInstant(value:unknown) {
  if (typeof value!=='string' || /\.\d{3}\d*[1-9]\d*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return invalid()
  return instant(value)
}
function notFuture(value:unknown,ctx:ReadContext) {
  const time=instant(value)
  if (time>ctx.asOf || time===ctx.asOf && /\.\d{3}\d*[1-9]\d*(?:Z|[+-]\d\d:\d\d)$/.test(String(value))) invalid()
  return time
}
function midnight(date:unknown) {
  if (typeof date!=='string' || !/^\d{4}-\d\d-\d\d$/.test(date)) return invalid()
  return instant(date+'T00:00:00Z')
}
function unique(seen:Set<string>,key:string) {
  if (seen.has(key)) invalid()
  seen.add(key)
}

export const aircloudBalance:Adapter={
  ...account,path:routes.balance,source:'aircloud-balance',
  refreshMetrics:['available_balance','ledger_balance','unposted_usage_cost'],
  decode(payload,ctx) {
    const row=object(payload.balance)
    checkAccount(row.account_id,ctx)
    const details={...completeAccount,currency:currency(row.currency),providerUpdatedAt:notFuture(row.as_of,ctx)}
    const available=decimal(row.balance),ledger=decimal(row.ledger_balance),unposted=nonnegative(row.unposted_usage_amount)
    if (decimal(combineDecimals(ledger,unposted,'subtract'))!==available) invalid()
    return [['available_balance',available,details],['ledger_balance',ledger,details],['unposted_usage_cost',unposted,details]]
  }
}
export const aircloudUsage:Adapter={
  ...account,path:routes.usage,source:'aircloud-usage',window:'previous_utc_day_from_underscore_to',history:'day',
  refreshMetrics:['daily_cost','daily_billable_seconds','daily_usage_records'],
  decode(payload,ctx) {
    const row=object(payload.summary),period=previousUtcDay(ctx.asOf)
    scoped(row,ctx)
    if (exactInstant(row.from_)!==period.periodStart || exactInstant(row.to)!==period.periodEnd) invalid()
    const value=nonnegative(row.total_amount),seconds=nonnegative(row.total_seconds),records=count(row.record_count)
    if (records==='0' && (value!=='0' || seconds!=='0')) invalid()
    const details={...period,...completeAccount}
    return [['daily_cost',value,{...details,currency:currency(row.currency),costEvidence:{billingAccountId:ctx.resourceId.slice(8)}}],
      ['daily_billable_seconds',seconds,details],['daily_usage_records',records,details]]
  }
}
export const forecastIds=['month_accrued_amount','projected_remaining','predicted_total','hourly_burn_rate','active_lease_count'] as const
const aircloudForecast:Adapter={
  ...account,path:routes.forecast,source:'aircloud-forecast',refreshMetrics:forecastIds,
  decode(payload,ctx) {
    const row=object(payload.forecast)
    scoped(row,ctx)
    if (row.month!==ctx.asOf.slice(0,7)) invalid()
    const period=utcCalendarMonth(ctx.asOf),money={...completeAccount,currency:currency(row.currency)}
    const estimate={...money,...period,quality:'estimated' as const}
    return [['month_accrued_amount',nonnegative(row.accrued_amount),{...period,...money}],
      ['projected_remaining',nonnegative(row.projected_remaining),estimate],['predicted_total',nonnegative(row.predicted_total),estimate],
      ['hourly_burn_rate',nonnegative(row.hourly_burn_rate),money],['active_lease_count',count(row.active_lease_count),completeAccount]]
  }
}

type ListName='invoices'|'transactions'|'prices'
function list(name:ListName) {
  const maxRequests=aircloudPageBudgets.get(routes[name])!
  return {maxRequests,async read(http:Parameters<NonNullable<Adapter['pagination']>['read']>[0]) {
    const items:Record<string,unknown>[]=[]
    const seen=new Set<string>()
    let expected:number|undefined
    for (let i=0;i<maxRequests;i++) {
      const row=object(await http.get(i*aircloudPageSize)),page=row[name]
      const total=Number(count(row.total))
      if (total>maxRequests*aircloudPageSize || expected!==undefined && expected!==total ||
          !Array.isArray(page) || page.length!==Math.min(aircloudPageSize,total-items.length)) invalid()
      expected=total
      for (const item of page) {
        const data=object(item)
        unique(seen,uuid(data.id))
        items.push(data)
      }
      if (items.length===total) return {items}
    }
    return invalid()
  }}
}
function items(payload:Record<string,unknown>) {
  return Array.isArray(payload.items) ? payload.items.map(object) : invalid()
}
export const invoiceFields=['subtotal','prepaid_credit_applied','tax_amount','total_due'] as const
const aircloudInvoices:Adapter={
  ...account,path:routes.invoices,source:'aircloud-invoices',pageParameter:'offset',pagination:list('invoices'),allowEmpty:true,
  refreshMetrics:invoiceFields.map(field=>'invoice_'+field),
  decode(payload,ctx) {
    const result:RawMetric[]=[]
    for (const row of items(payload)) {
      checkAccount(row.account_id,ctx)
      if (typeof row.status!=='string' || !row.status) invalid()
      if (!['issued','paid','overdue','payment_failed'].includes(row.status)) continue
      const issued=notFuture(row.issued_at,ctx),periodStart=midnight(row.period_start)
      const periodEnd=new Date(Date.parse(midnight(row.period_end))+86_400_000).toISOString()
      if (periodEnd<=periodStart || periodEnd>issued) invalid()
      const details={currency:currency(row.currency),resourceId:dimensionId(ctx.resourceId,'invoice',uuid(row.id)),
        coverage:'resource' as const,periodStart,periodEnd,reportedDate:issued.slice(0,10)}
      for (const field of invoiceFields) result.push(['invoice_'+field,decimal(row[field]),details])
    }
    return result
  }
}
const aircloudTransactions:Adapter={
  ...account,path:routes.transactions,source:'aircloud-transactions',pageParameter:'offset',pagination:list('transactions'),
  allowEmpty:true,refreshMetrics:['transaction_amount'],
  decode(payload,ctx) {
    return items(payload).map(row=>{
      checkAccount(row.account_id,ctx)
      const created=notFuture(row.created_at,ctx)
      const type=row.type
      if (typeof type!=='string' || !/^[a-z][a-z0-9_-]{0,63}$/i.test(type)) return invalid()
      return ['transaction_amount',decimal(row.amount),{currency:currency(row.currency),coverage:'resource',
        resourceId:dimensionId(ctx.resourceId,'transaction',type,uuid(row.id)),reportedDate:created.slice(0,10),providerUpdatedAt:created}]
    })
  }
}
export const priceFields=[['input_price_per_mtok','realtime_input_price'],['output_price_per_mtok','realtime_output_price'],
  ['cached_input_price_per_mtok','realtime_cached_input_price']] as const
const aircloudPrices:Adapter={
  ...account,path:routes.prices,source:'aircloud-prices',pageParameter:'offset',pagination:list('prices'),allowEmpty:true,
  refreshMetrics:priceFields.map(([,metric])=>metric),
  decode(payload,ctx) {
    const seen=new Set<string>()
    const result:RawMetric[]=[]
    for (const row of items(payload)) {
      if (row.request_class!=='realtime' || row.is_current!==true || row.expires_at!==null && instant(row.expires_at)<=ctx.asOf) invalid()
      const model=uuid(row.model_id),code=currency(row.currency)
      unique(seen,model+'/'+code)
      const details={currency:code,providerUpdatedAt:notFuture(row.effective_at,ctx),coverage:'resource' as const,
        resourceId:dimensionId('price','realtime',model,code)}
      for (const [field,key] of priceFields) {
        if (field==='cached_input_price_per_mtok' && row[field]===null) continue
        result.push([key,nonnegative(row[field]),details])
      }
    }
    return result
  }
}

export const inferenceCommon=['requests','tokens','input_tokens','output_tokens'] as const
export const inferenceExtra=['cached_tokens','reasoning_tokens','committed_tokens'] as const
export const inferenceIds=[...inferenceCommon,...inferenceExtra].map(key=>'inference_'+key).concat(
  ...['model','project'].map(dim=>inferenceCommon.map(key=>'inference_'+dim+'_'+key)))
const aircloudInference:Adapter={
  ...account,path:routes.inference,source:'aircloud-inference-detail',refreshMetrics:inferenceIds,
  pagination:{maxRequests:1,async read(http,asOf) {return {requestedAt:asOf,report:await http.get()}}},
  decode(payload,ctx) {
    const row=object(object(payload.report).usage)
    scoped(row,ctx)
    const periodStart=instant(row.since),periodEnd=notFuture(row.until,ctx)
    // Accept the start of this request's hour bucket through the actual response receipt.
    const firstBucket=instant(payload.requestedAt).slice(0,13)+':00:00.000Z'
    if (row.interval!=='hour' || periodEnd<firstBucket || Date.parse(periodEnd)-Date.parse(periodStart)!==86_400_000) invalid()
    const period={periodStart,periodEnd,providerUpdatedAt:periodEnd}
    const result:RawMetric[]=[...inferenceCommon,...inferenceExtra].map(key=>['inference_'+key,count(row[key]),{...period,...completeAccount}])
    for (const dim of ['model','project'] as const) {
      const group=row['by_'+dim],seen=new Set<string>()
      if (!Array.isArray(group)) return invalid()
      for (const raw of group) {
        const entry=object(raw)
        let resourceId:string
        if (dim==='project') resourceId=entry.project_id===null ? ctx.resourceId+'/unassigned-project' : dimensionId(ctx.resourceId,'project',uuid(entry.project_id))
        else {
          if (typeof entry.slug!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.\/-]{0,191}$/.test(entry.slug)) return invalid()
          resourceId=dimensionId(ctx.resourceId,'model',entry.slug)
        }
        unique(seen,resourceId)
        for (const key of inferenceCommon) result.push(['inference_'+dim+'_'+key,count(entry[key]),{...period,resourceId,coverage:'resource'}])
      }
    }
    return result
  }
}
export const aircloudReports=[aircloudUsage,aircloudForecast,aircloudInvoices,aircloudTransactions,aircloudInference,aircloudPrices,
  {...aircloudChargeback,resourceId:accountId}] as const
