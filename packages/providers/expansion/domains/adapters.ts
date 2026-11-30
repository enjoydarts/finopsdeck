import {combineDecimals,currency,decimal,instant,object,previousUtcDay,ProviderError} from '../../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext,SupplementalAdapter} from '../../src/collectors.ts'
import {addValue,dimensionId} from '../../src/usage-quantities.ts'

function dynadot(payload:Record<string,unknown>):RawMetric[] {
  const result = object(payload.GetAccountBalanceResponse)
  if (decimal(result.ResponseCode) !== '0' || result.Status !== 'success' || !Array.isArray(result.BalanceList)) {
    throw new ProviderError('invalid_response')
  }
  const seen = new Set<string>()
  return result.BalanceList.map(raw => {
    const row = object(raw)
    const code = currency(row.Currency)
    if (seen.has(code)) throw new ProviderError('invalid_response')
    seen.add(code)
    return ['account_balance',row.Amount,{currency:code}]
  })
}

function namesilo(payload:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  const reply = object(payload.reply)
  if (decimal(reply.code) !== '300' || object(payload.request).operation !== 'getAccountBalance') throw new ProviderError('invalid_response')
  return [['account_balance',reply.balance,{currency:currency(ctx.billingCurrency)}]]
}

function gandi(payload:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  if (typeof payload.grid !== 'string') throw new ProviderError('invalid_response')
  const points:RawMetric[] = []
  if (payload.prepaid != null) {
    const prepaid = object(payload.prepaid)
    const details = {currency:currency(prepaid.currency)}
    points.push(['account_balance',prepaid.amount,details])
    if (prepaid.warning_threshold != null) points.push(['prepaid_warning_threshold',prepaid.warning_threshold,details])
  }
  if (ctx.billingCurrency) {
    const details = {currency:currency(ctx.billingCurrency)}
    for (const [id,value] of [['annual_purchases',payload.annual_balance],['outstanding_orders',payload.outstanding_amount]] as const) {
      if (value != null) points.push([id,value,details])
    }
  }
  return points
}

function dnsimpleCharges(payload:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  const page = object(payload.pagination)
  const rows = payload.data
  if (!Array.isArray(rows) || decimal(page.total_entries,true) !== String(rows.length) ||
      Number(decimal(page.total_pages,true)) > 1) throw new ProviderError('invalid_response')
  const period = previousUtcDay(ctx.asOf)
  const date = period.periodStart.slice(0,10)
  const code = currency(ctx.billingCurrency)
  const products = new Map<string,string>()
  const seen = new Set<string>()
  let issued = '0', collected = '0', unpaid = '0', refunded = 0
  for (const raw of rows) {
    const row = object(raw)
    const invoiced = instant(row.invoiced_at)
    if (invoiced < period.periodStart || invoiced >= period.periodEnd) continue
    const reference = row.reference
    if (typeof reference !== 'string' || !reference.length || seen.has(reference) || typeof row.state !== 'string' ||
      !Array.isArray(row.items)) throw new ProviderError('invalid_response')
    seen.add(reference)
    issued = combineDecimals(issued,decimal(row.total_amount),'add')
    unpaid = combineDecimals(unpaid,decimal(row.balance_amount),'add')
    if (row.state === 'collected') collected = combineDecimals(collected,decimal(row.total_amount),'add')
    else if (row.state === 'refunded') refunded++
    for (const rawItem of row.items) {
      const item = object(rawItem)
      addValue(products,dimensionId('product',item.product_type),item.amount)
    }
  }
  if (!seen.size) return []
  const details = {...period,reportedDate:date,currency:code}
  return [['daily_issued_charges',issued,{...details,costEvidence:{billingAccountId:ctx.resourceId}}],
    ['daily_collected_charges',collected,details],['daily_outstanding',unpaid,details],
    ['daily_refunded_charges',String(refunded),{...period,reportedDate:date}],
    ...Array.from(products,([resourceId,amount]):RawMetric => ['daily_product_charges',amount,{...details,resourceId}])]
}

function inventoryCount(key:string) {
  return (payload:Record<string,unknown>):RawMetric[] => [[key,decimal(object(payload.pagination).total_entries,true)]]
}
const organization = (credentials:Readonly<Record<string,string>>) => 'organization/' + credentials.organizationId

export const domainAdapters: readonly (readonly [string,Adapter])[] = [
  ['dynadot',{path:'/api3.json?command=get_account_balance',auth:'account-query-key',allowEmpty:true,decode:dynadot}],
  ['namesilo',{path:'/api/getAccountBalance?version=1&type=json',auth:'account-query-key',decode:namesilo}],
  ['gandi',{path:'/v5/billing/info/{organizationId}',auth:'bearer',resourceId:organization,allowEmpty:true,decode:gandi}],
  ['dnsimple',{path:'/v2/{organizationId}/billing/charges?per_page=100',auth:'bearer',resourceId:organization,
    history:'day',window:'previous_utc_day_start_end_snake_dates',allowEmpty:true,decode:dnsimpleCharges}]
]
export const domainSupplementalAdapters: readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['dnsimple',[
    {path:'/v2/{organizationId}/domains?per_page=1',auth:'bearer',decode:inventoryCount('domain_count')},
    {path:'/v2/{organizationId}/zones?per_page=1',auth:'bearer',decode:inventoryCount('zone_count')}
  ]]
]
