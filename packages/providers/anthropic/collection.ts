import {instant,object,previousUtcDay,ProviderError,type CollectionPage,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {anthropicEnterpriseLegacyCost,anthropicEnterpriseLegacyUsage} from '../src/anthropic-enterprise-legacy.ts'
import {anthropicLegacyCost,anthropicLegacyUsage} from '../src/anthropic-legacy.ts'
import {collectReports,type CollectionReport} from '../src/collection-reports.ts'
import {adapters,type Adapter,type RawMetric} from '../src/collectors.ts'
import {prioritySupplemental} from '../src/priority-supplemental.ts'

const day = 86_400_000
const firstReportDate = Date.UTC(2026,0,1)
const maximumDays = 31

function midnight(value:unknown) {
  // instant() normalizes to milliseconds. A submillisecond offset also lies outside the day boundary.
  if (typeof value !== 'string' || /\.\d*[1-9]/.test(value)) throw new ProviderError('invalid_response')
  const timestamp = instant(value)
  if (!timestamp.endsWith('T00:00:00.000Z')) throw new ProviderError('invalid_response')
  return timestamp
}

function rangeAdapter(singleDay:Adapter,start:string,end:string):Adapter {
  const legacy = singleDay.auth === 'anthropic-legacy'
  const days = (Date.parse(end) - Date.parse(start)) / day
  const params = new URLSearchParams({[legacy ? 'bucket_width' : 'time_bucket_width']:'1d',limit:String(days),starting_at:start,ending_at:end})
  return {
    auth:singleDay.auth,path:singleDay.path.split('?')[0] + '?' + params,
    decode(payload,ctx) {
      if (!Array.isArray(payload.data) || payload.data.length > days || legacy && payload.data.length !== days ||
        payload.has_more !== false || payload.next_page !== null) throw new ProviderError('invalid_response')
      // Analytics omits inactive days. Its empty response still has a required export watermark (possibly null).
      if (!payload.data.length) return singleDay.decode(payload,ctx)
      const seen = new Set<string>()
      const metrics:RawMetric[] = []
      for (const item of payload.data) {
        const bucket = object(item)
        const from = midnight(bucket.starting_at)
        const until = midnight(bucket.ending_at)
        if (from < start || until > end || Date.parse(until) - Date.parse(from) !== day || seen.has(from)) {
          throw new ProviderError('invalid_response')
        }
        seen.add(from)
        // Reuse the exact day decoder for units, export freshness and the originating report's cost evidence.
        metrics.push(...singleDay.decode({...payload,data:[bucket]},{...ctx,asOf:until}))
      }
      return metrics
    }
  }
}

function anthropicReports(asOf:string, wrap:(adapter:Adapter)=>Adapter, receivedAt?:()=>string):CollectionReport[] {
  return [
    {primary:adapters.get('anthropic')!,console:anthropicLegacyCost,enterprise:anthropicEnterpriseLegacyCost},
    {primary:prioritySupplemental.get('anthropic')![0]!,console:anthropicLegacyUsage,enterprise:anthropicEnterpriseLegacyUsage}
  ].map(report=>({adapter:wrap(report.primary),asOf,resourceId:'account',receivedAt,anthropicCompatibility:{
    console:wrap(report.console),enterprise:wrap(report.enterprise)
  }}))
}

export function collectAnthropicHistory(manifest:Manifest,credentials:Record<string,string>,dayEnd:string,observedAt:string,
  fetcher:typeof fetch,receivedAt = ()=>observedAt):Promise<CollectionPage> {
  // The HTTP query and each fallback decoder use the requested day. Observations use the report receipt.
  const reports = anthropicReports(dayEnd,adapter=>({
    ...adapter,decode:(payload,ctx)=>adapter.decode(payload,{...ctx,asOf:dayEnd})
  }),receivedAt)
  return collectReports(manifest,credentials,reports,fetcher,'history')
}

/** Fetch daily organization totals over the most recent 31 closed UTC days. */
export async function collectAnthropicSnapshot(manifest:Manifest,credentials:Record<string,string>,asOf:string,
  fetcher:typeof fetch=fetch,receivedAt?:()=>string):Promise<CollectionPage> {
  if (manifest.id !== 'anthropic' || manifest.allowedOrigins.length !== 1 || manifest.allowedOrigins[0] !== 'https://api.anthropic.com') {
    throw new ProviderError('invalid_manifest')
  }
  const now = instant(asOf,true)
  const end = previousUtcDay(now).periodEnd
  const start = new Date(Math.max(firstReportDate,Date.parse(end) - maximumDays * day)).toISOString()
  if (start >= end) return {observations:[],refreshMetricIds:[]}
  const reports = anthropicReports(now,adapter=>rangeAdapter(adapter,start,end),receivedAt)
  const page = await collectReports(manifest,credentials,reports,fetcher)
  const latest = new Map<string,ProviderObservation>()
  const historical:ProviderObservation[] = []
  for (const point of page.observations) {
    const current = latest.get(point.metricId)
    if (!current || point.periodStart! > current.periodStart!) {
      if (current) historical.push(current)
      latest.set(point.metricId,point)
    } else historical.push(point)
  }
  return {...page,observations:[...latest.values()],refreshMetricIds:[],...(historical.length ? {historicalObservations:historical} : {})}
}
