import {decimal, JsonNumber, object, previousUtcDay, ProviderError, type Endpoint, type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import type {RawMetric, ReadContext} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'

export const cloudflareR2BandwidthEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/graphql',
  graphql:{
    operationName:'R2Bandwidth',
    variables:['accountId','timeFrom','timeTo'],
    query:`query R2Bandwidth($accountId: string!, $timeFrom: Time!, $timeTo: Time!) {
      viewer {
        accounts(filter: {accountTag: $accountId}) {
          accountTag
          bandwidth: r2BandwidthUsageAdaptiveGroups(limit: 1, filter: {datetime_geq: $timeFrom, datetime_lt: $timeTo}) {
            sum { bytesUpload bytesDownload }
            max { bandwidthLimitBitsPerSecond }
          }
        }
      }
    }`
  }
}

function unsignedInteger(value: unknown): bigint {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  const integer = BigInt(decimal(value,true))
  if (integer > 0xffff_ffff_ffff_ffffn) throw new ProviderError('invalid_response')
  return integer
}

export function cloudflareR2Bandwidth(value: unknown, accountId: string, ctx: ReadContext): ProviderObservation[] {
  const response = object(value)
  if (response.errors != null && (!Array.isArray(response.errors) || response.errors.length)) {
    throw new ProviderError('invalid_response')
  }
  const accounts = object(object(response.data).viewer).accounts
  if (!Array.isArray(accounts) || accounts.length !== 1) throw new ProviderError('invalid_response')
  const account = object(accounts[0])
  if (typeof account.accountTag !== 'string' || account.accountTag.toLowerCase() !== accountId.toLowerCase()) {
    throw new ProviderError('invalid_response')
  }
  const groups = account.bandwidth
  if (!Array.isArray(groups) || groups.length > 1) throw new ProviderError('invalid_response')
  if (groups.length === 0) return []

  const row = object(groups[0])
  const sum = row.sum == null ? {} : object(row.sum)
  const max = row.max == null ? {} : object(row.max)
  if (!Object.hasOwn(sum,'bytesUpload') && !Object.hasOwn(sum,'bytesDownload') && !Object.hasOwn(max,'bandwidthLimitBitsPerSecond')) {
    throw new ProviderError('invalid_response')
  }

  const window = previousUtcDay(ctx.asOf)
  // The adaptive dataset excludes transfers smaller than 100 KiB.
  const details = {...window,reportedDate:window.periodStart.slice(0,10),resourceId:'account',
    coverage:'account',quality:'estimated',completeness:'partial'} as const
  const metrics: RawMetric[] = []
  if (sum.bytesUpload != null) metrics.push(['r2_bandwidth_analytics_upload_bytes',String(unsignedInteger(sum.bytesUpload)),details])
  if (sum.bytesDownload != null) metrics.push(['r2_bandwidth_analytics_download_bytes',String(unsignedInteger(sum.bytesDownload)),details])
  if (max.bandwidthLimitBitsPerSecond != null) {
    // An eighth equals 125 thousandths, so the conversion stays exact.
    const thousandths = unsignedInteger(max.bandwidthLimitBitsPerSecond) * 125n
    metrics.push(['r2_bandwidth_analytics_limit_bytes_per_second',decimal(thousandths.toString() + 'e-3'),details])
  }
  return metrics.length ? observations(ctx,metrics) : []
}
