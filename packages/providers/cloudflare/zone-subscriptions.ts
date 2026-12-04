import {
  cloudflareZonePageLimit, cloudflareZonePageSize, decimal, fetchCloudflareZoneBilling, JsonNumber,
  object, ProviderError, type Manifest
} from '../../plugin-sdk/src/index.ts'
import {cloudflareCredentials} from './adapter.ts'
import {cloudflareSubscriptionFields} from './billing-evidence.ts'
import {isCloudflareSubscriptionId} from './workers-subscription.ts'

export {cloudflareZonePageLimit}

const zoneStatuses = ['initializing','pending','active','moved'] as const
const zoneTypes = ['full','partial','secondary','internal'] as const
const zoneIdentifier = /^[a-f\d]{32}$/i
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

export interface CloudflareZone {
  id:string
  name:string
  status:typeof zoneStatuses[number] | null
  type:typeof zoneTypes[number] | null
}

export interface CloudflareZoneSubscription {
  id:string | null
  plan:string | null
  state:string | null
  frequency:string | null
  periodStart:string | null
  periodEnd:string | null
  currency:string | null
  amount:string | null
  externallyManaged:boolean | null
  isContract:boolean | null
}

function envelope(value:unknown, paginated = false) {
  const payload = object(value)
  if (payload.success !== true || (payload.errors !== undefined && (!Array.isArray(payload.errors) || payload.errors.length)) ||
      (!paginated && payload.result_info !== undefined)) throw new ProviderError('invalid_response')
  return payload
}

function zoneRow(value:unknown, accountId:string):CloudflareZone {
  const {id,name,status,type,account} = object(value)
  if (typeof id !== 'string' || !zoneIdentifier.test(id) || object(account).id !== accountId ||
      typeof name !== 'string' || name.length > 253 || !name.replace(/\.$/,'').split('.').every(label => domainLabel.test(label))) {
    throw new ProviderError('invalid_response')
  }
  return {
    id,name,
    status:zoneStatuses.find(value => value === status) ?? null,
    type:zoneTypes.find(value => value === type) ?? null
  }
}

function nonnegativeInteger(value:unknown):number | undefined {
  if (value === undefined) return undefined
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  const number = Number(decimal(value,true))
  if (!Number.isSafeInteger(number)) throw new ProviderError('invalid_response')
  return number
}

function hasNextZonePage(metadata:unknown, page:number, count:number) {
  const info = metadata === undefined ? {} : object(metadata)
  const reportedPage = nonnegativeInteger(info.page)
  const reportedCount = nonnegativeInteger(info.count)
  const pageSize = nonnegativeInteger(info.per_page) ?? cloudflareZonePageSize
  const totalPages = nonnegativeInteger(info.total_pages)
  // The documented total_count is unfiltered, including accounts outside this query.
  nonnegativeInteger(info.total_count)
  if ((reportedPage !== undefined && reportedPage !== page) || (reportedCount !== undefined && reportedCount !== count) ||
      pageSize < 5 || pageSize > cloudflareZonePageSize || count > pageSize ||
      (totalPages !== undefined && (count === 0 ? page < totalPages : page > totalPages))) {
    throw new ProviderError('invalid_response')
  }
  return page < cloudflareZonePageLimit && (totalPages === undefined ? count === pageSize : page < totalPages)
}

function responseInfoCode(value:unknown):number {
  const {code,message,documentation_url:documentationUrl,source} = object(value)
  const number = nonnegativeInteger(code)
  if (number === undefined || number < 1000 || typeof message !== 'string' ||
      (documentationUrl !== undefined && typeof documentationUrl !== 'string')) throw new ProviderError('invalid_response')
  if (source !== undefined) {
    const {pointer} = object(source)
    if (pointer !== undefined && typeof pointer !== 'string') throw new ProviderError('invalid_response')
  }
  return number
}

function documentedMissingSubscription(value:unknown) {
  try {
    const payload = object(value)
    if (payload.success !== false || !Array.isArray(payload.errors) || payload.errors.length !== 1 ||
        (payload.messages !== undefined && !Array.isArray(payload.messages)) ||
        (payload.result !== undefined && payload.result !== null) || payload.result_info !== undefined) return false
    if (responseInfoCode(payload.errors[0]) !== 1207) return false
    payload.messages?.forEach(responseInfoCode)
    return true
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'invalid_response') return false
    throw error
  }
}

function subscription(value:unknown, scope:'zone' | 'account'):CloudflareZoneSubscription {
  const row = object(envelope(value).result)
  const id = typeof row.id === 'string' && isCloudflareSubscriptionId(row.id) ? row.id : null
  const result = cloudflareSubscriptionFields(row,id,scope)
  const plan = row.rate_plan !== null && typeof row.rate_plan === 'object' ? row.rate_plan as Record<string,unknown> : {}
  const conflictingPeriod = result.periodStart !== null && result.periodEnd !== null &&
    Date.parse(result.periodStart) >= Date.parse(result.periodEnd)
  return {
    ...result,
    periodStart:conflictingPeriod ? null : result.periodStart,
    periodEnd:conflictingPeriod ? null : result.periodEnd,
    externallyManaged:typeof plan.externally_managed === 'boolean' ? plan.externally_managed : null,
    isContract:typeof plan.is_contract === 'boolean' ? plan.is_contract : null
  }
}

export async function readCloudflareZones(manifest:Manifest, credentials:Record<string,string>, page:number, fetcher:typeof fetch = fetch) {
  const account = cloudflareCredentials(credentials)
  const {payload} = await fetchCloudflareZoneBilling(manifest,account,{kind:'zones',page},fetcher)
  const {result,result_info} = envelope(payload,true)
  if (!Array.isArray(result)) throw new ProviderError('invalid_response')
  const hasNext = hasNextZonePage(result_info,page,result.length)
  const rows = result.map(value => zoneRow(value,account.accountId!))
  if (new Set(rows.map(zone => zone.id.toLowerCase())).size !== rows.length) throw new ProviderError('invalid_response')
  return {rows,hasNext}
}

export async function readCloudflareZone(manifest:Manifest, credentials:Record<string,string>, zoneId:string, fetcher:typeof fetch = fetch) {
  const account = cloudflareCredentials(credentials)
  const {payload} = await fetchCloudflareZoneBilling(manifest,account,{kind:'zone',zoneId},fetcher)
  const zone = zoneRow(envelope(payload).result,account.accountId!)
  if (zone.id !== zoneId) throw new ProviderError('invalid_response')
  return zone
}

export async function readCloudflareZoneSubscription(manifest:Manifest, credentials:Record<string,string>, zoneId:string,
  fetcher:typeof fetch = fetch):Promise<CloudflareZoneSubscription | null> {
  const {payload,status} = await fetchCloudflareZoneBilling(manifest,cloudflareCredentials(credentials),{kind:'zone-subscription',zoneId},fetcher)
  if (status === 404) {
    if (documentedMissingSubscription(payload)) return null
    throw new ProviderError('upstream_error',undefined,404)
  }
  return subscription(payload,'zone')
}

export async function readCloudflareAccountSubscription(manifest:Manifest, credentials:Record<string,string>, subscriptionId:string,
  fetcher:typeof fetch = fetch):Promise<CloudflareZoneSubscription | null> {
  const {payload,status} = await fetchCloudflareZoneBilling(manifest,cloudflareCredentials(credentials),
    {kind:'account-subscription',subscriptionId},fetcher)
  if (status === 404) return null
  const row = subscription(payload,'account')
  if (row.id !== subscriptionId) throw new ProviderError('invalid_response')
  return row
}
