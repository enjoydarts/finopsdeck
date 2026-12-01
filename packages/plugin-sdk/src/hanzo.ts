import {ProviderError} from './types.ts'
import {previousUtcDay} from './time.ts'

export const hanzoOrigin='https://api.hanzo.ai'
export const hanzoRoutes={
  wallet:'/v1/billing/balance',usage:'/v1/billing/usage',llm:'/v1/usage/summary',
  routed:'/v1/billing/usage/accounts',credit:'/v1/billing/credit-balance',grants:'/v1/billing/credits',caps:'/v1/billing/alerts',subscriptions:'/v1/billing/subscriptions',invoices:'/v1/billing/invoices'
} as const
export const hanzoInvoicePages=5,hanzoInvoiceSize=50
export function hanzoUrl(path:string,asOf?:string):URL{
  if(!Object.values<string>(hanzoRoutes).includes(path))throw new ProviderError('invalid_manifest')
  const url=new URL(path,hanzoOrigin)
  if(path===hanzoRoutes.llm){
    if(!asOf)throw new ProviderError('invalid_manifest')
    const {periodStart,periodEnd}=previousUtcDay(asOf)
    url.searchParams.set('range','custom')
    url.searchParams.set('start',periodStart)
    url.searchParams.set('end',periodEnd)
  }
  if(path===hanzoRoutes.invoices)url.searchParams.set('limit',String(hanzoInvoiceSize))
  return url
}
