import {previousUtcDay} from './time.ts'
import {ProviderError} from './types.ts'

export const telnyxOrigin='https://api.telnyx.com'
export const telnyxIdentifier=/^[a-z][a-z0-9_-]{0,79}$/
export const telnyxUuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export const telnyxPaths={
  balance:'/v2/balance', invoices:'/v2/invoices', managed:'/v2/managed_accounts', options:'/v2/usage_reports/options',
  channels:'/v2/managed_accounts/allocatable_global_outbound_channels', usage:'/v2/usage_reports'
} as const
export const telnyxListSize=25
export const telnyxUsageSize=100
export type TelnyxRead={kind:'invoices'|'managed';page:number}|{kind:'child';id:string}|{kind:'options';product?:string}|
  {kind:'usage';page:number;product:string;dimensions:readonly string[];metrics:readonly string[];managed?:true}
const safeDimensions=new Set(['currency','direction','country_code','country_iso','message_type','product_name','record_type',
  'billing_group_id','connection_id','messaging_profile_id','sim_card_id','mnc','mcc','date','service_type'])
export function telnyxUsageDimensions(options:readonly string[]) {
  const secondary=['billing_group_id','messaging_profile_id','connection_id','sim_card_id','direction','product_name','record_type',
    'country_code','country_iso','message_type','service_type','mcc','mnc','date'].find(key=>options.includes(key))
  return [...(options.includes('currency')?['currency']:[]),...(secondary?[secondary]:[])]
}
export function telnyxUrl(path:string,read?:TelnyxRead,asOf?:string) {
  const invalid=()=>{throw new ProviderError('invalid_manifest')}
  if(!read) {
    if(path!==telnyxPaths.balance&&path!==telnyxPaths.channels) return invalid()
    return new URL(path,telnyxOrigin)
  }
  const expected=read.kind==='child'?telnyxPaths.managed+'/':telnyxPaths[read.kind]
  if(path!==expected)return invalid()
  const url=new URL(path,telnyxOrigin)
  if(read.kind==='child'){
    if(!telnyxUuid.test(read.id))return invalid()
    url.pathname+=read.id
  }
  if(read.kind==='options'&&read.product!==undefined){
    if(!telnyxIdentifier.test(read.product))return invalid()
    url.searchParams.set('product',read.product)
  }
  if('page' in read){
    if(!Number.isSafeInteger(read.page)||read.page<1||read.page>100000)return invalid()
    url.searchParams.set('page[number]',String(read.page))
    url.searchParams.set('page[size]',String(read.kind==='usage'?telnyxUsageSize:telnyxListSize))
  }
  if(read.kind==='invoices')url.searchParams.set('sort','-period_start')
  if(read.kind==='managed')url.searchParams.set('include_cancelled_accounts','true')
  if(read.kind==='usage'){
    if(!asOf||!telnyxIdentifier.test(read.product)||read.metrics.length<1||read.metrics.length>64||
      !read.metrics.every(key=>telnyxIdentifier.test(key))||new Set(read.metrics).size!==read.metrics.length||
      read.dimensions.length<1||read.dimensions.length>2||new Set(read.dimensions).size!==read.dimensions.length||
      !read.dimensions.every(dimension=>safeDimensions.has(dimension)))return invalid()
    const {periodStart,periodEnd}=previousUtcDay(asOf)
    url.searchParams.set('start_date',periodStart.replace('.000Z','Z'))
    url.searchParams.set('end_date',periodEnd.replace('.000Z','Z'))
    url.searchParams.set('product',read.product)
    url.searchParams.set('dimensions',read.dimensions.join(','))
    url.searchParams.set('metrics',read.metrics.join(','))
    if(read.managed)url.searchParams.set('managed_accounts','true')
    url.searchParams.set('format','json')
  }
  return url
}
