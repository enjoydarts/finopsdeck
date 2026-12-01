import {currency,decimal,object,ProviderError} from '../../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext,SupplementalAdapter} from '../../src/collectors.ts'
import {dnsimpleBilling,dnsimpleReports} from '../../dnsimple/adapter.ts'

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

const organization = (credentials:Readonly<Record<string,string>>) => 'organization/' + credentials.organizationId

export const domainAdapters: readonly (readonly [string,Adapter])[] = [
  ['dynadot',{path:'/api3.json?command=get_account_balance',auth:'account-query-key',allowEmpty:true,decode:dynadot}],
  ['namesilo',{path:'/api/getAccountBalance?version=1&type=json',auth:'account-query-key',decode:namesilo}],
  ['gandi',{path:'/v5/billing/info/{organizationId}',auth:'bearer',resourceId:organization,allowEmpty:true,decode:gandi}],
  ['dnsimple',dnsimpleBilling]
]
export const domainSupplementalAdapters: readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['dnsimple',dnsimpleReports]
]
