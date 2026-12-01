import {currency,decimal,object,ProviderError} from '../../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext,SupplementalAdapter} from '../../src/collectors.ts'
import {dnsimpleBilling,dnsimpleReports} from '../../dnsimple/adapter.ts'
import {gandiBilling} from '../../gandi/adapter.ts'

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


export const domainAdapters: readonly (readonly [string,Adapter])[] = [
  ['dynadot',{path:'/api3.json?command=get_account_balance',auth:'account-query-key',allowEmpty:true,decode:dynadot}],
  ['namesilo',{path:'/api/getAccountBalance?version=1&type=json',auth:'account-query-key',decode:namesilo}],
  ['gandi',gandiBilling],
  ['dnsimple',dnsimpleBilling]
]
export const domainSupplementalAdapters: readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['dnsimple',dnsimpleReports]
]
