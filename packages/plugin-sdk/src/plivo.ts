import {previousUtcDay,previousUtcMonth,utcCalendarMonth} from './time.ts'
import {ProviderError} from './types.ts'

export type PlivoRead='account'|'day'|'closed-month'|'month-to-date'
export const plivoOrigin='https://api.plivo.com'
export const plivoPaths={account:'/v1/Account/{authId}/',summary:'/v1/Account/{authId}/UsageSummary/'} as const
export const plivoDayPages=5
export function plivoWindow(read:Exclude<PlivoRead,'account'>,asOf:string){
  if(read==='day')return previousUtcDay(asOf)
  if(read==='closed-month')return previousUtcMonth(asOf)
  return {periodStart:utcCalendarMonth(asOf).periodStart,periodEnd:previousUtcDay(asOf).periodEnd}
}
export function plivoUrl(read:PlivoRead|undefined,path:string,authId:string,asOf?:string):URL{
  if(!read||!['account','day','closed-month','month-to-date'].includes(read)||
    path!==(read==='account'?plivoPaths.account:plivoPaths.summary))throw new ProviderError('invalid_manifest')
  const url=new URL(path.replace('{authId}',authId),plivoOrigin)
  if(read!=='account'){
    if(!asOf)throw new ProviderError('invalid_manifest')
    const {periodStart,periodEnd}=plivoWindow(read,asOf)
    if(periodEnd<=periodStart)throw new ProviderError('invalid_manifest')
    url.searchParams.set('granularity',read==='day'?'day':'month')
    url.searchParams.set('from_date',periodStart.slice(0,10))
    url.searchParams.set('to_date',periodEnd.slice(0,10))
    url.searchParams.set('page_size',read==='day'?'100':'1')
  }
  return url
}
export function plivoCursor(value:unknown):string{
  if(typeof value!=='string'||!value.length||value.length>2048||/[^\x21-\x7e]/.test(value))throw new ProviderError('invalid_response')
  return value
}
