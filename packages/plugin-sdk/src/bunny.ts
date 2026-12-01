import {ProviderError} from './types.ts'
import {previousUtcDay} from './time.ts'

export const bunnyDailyPath='/statistics?loadBandwidthUsed=true&loadRequestsServed=true&loadOriginTraffic=true&loadOriginResponseTimes=true&loadOriginShieldBandwidth=true&loadErrors=true'
export const bunnyInventoryPath='/pullzone?perPage=5&includeCertificate=false'
export const bunnyBillingPaths=['/billing','/billing/summary','/billing/payment-requests'] as const
export const bunnyZoneId=(value:string)=>/^[1-9]\d{0,18}$/.test(value) && BigInt(value)<=9223372036854775807n

export function bunnyUrl(path:string,asOf:string|undefined,page?:number|string) {
  const origin='https://api.bunny.net'
  if (path===bunnyInventoryPath) {
    const number=page ?? 1
    if (typeof number!=='number' || !Number.isInteger(number) || number<1 || number>2147483647) throw new ProviderError('unsupported_cursor')
    const url=new URL(path,origin)
    url.searchParams.set('page',String(number))
    return url
  }
  if (page!==undefined) throw new ProviderError('unsupported_cursor')
  if (bunnyBillingPaths.some(route=>route===path)) return new URL(path,origin)
  const prefix=bunnyDailyPath+'&pullZone='
  if (path!==bunnyDailyPath && !(path.startsWith(prefix) && bunnyZoneId(path.slice(prefix.length)))) throw new ProviderError('invalid_manifest')
  if (!asOf) throw new ProviderError('invalid_timestamp')
  const period=previousUtcDay(asOf)
  const url=new URL(path,origin)
  url.searchParams.set('dateFrom',period.periodStart)
  url.searchParams.set('dateTo',new Date(Date.parse(period.periodEnd)-1).toISOString())
  return url
}
