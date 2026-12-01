import {previousUtcDay,utcCalendarMonth} from './time.ts'
import {instant} from './validation.ts'
import {ProviderError} from './types.ts'

export const civoOrigin='https://api.civo.com'
export const civoChargesPath='/v2/charges'
export const civoDailyWindow='previous_utc_day_from_to'
export const civoMonthWindow='current_utc_billing_month'
export function civoUrl(path:string,window:string|undefined,asOf:string|undefined) {
  const url=new URL(path,civoOrigin)
  if (['/v2/quota','/v2/regions','/v2/sizes'].includes(path) && window===undefined) return url
  if (path!==civoChargesPath || (window!==civoDailyWindow && window!==civoMonthWindow)) throw new ProviderError('invalid_manifest')
  const now=instant(asOf,true)
  const period=window===civoDailyWindow?previousUtcDay(now):{periodStart:utcCalendarMonth(now).periodStart,periodEnd:now}
  if (period.periodStart>=period.periodEnd) throw new ProviderError('invalid_timestamp')
  url.searchParams.set('from',period.periodStart)
  url.searchParams.set('to',period.periodEnd)
  return url
}
