import {createProviderHttp, decimal, instant, JsonNumber, object, ProviderError, type Manifest} from '../../plugin-sdk/src/index.ts'
import {cloudflareCredentials} from './adapter.ts'

const origin = 'https://api.cloudflare.com'
const pageSize = 50
const labelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u
const statuses = [
  'active', 'registration_pending', 'transfer_pending', 'expired', 'suspended', 'redemption_period', 'pending_delete'
] as const

export type CloudflareRegistrarStatus = typeof statuses[number]
export interface CloudflareRegistrarRegistration {
  domainName: string
  createdAt: string
  expiresAt: string | null
  status: CloudflareRegistrarStatus
  autoRenew: boolean
  locked: boolean
  privacyMode: 'off' | 'redaction'
}

function invalid(): never {
  throw new ProviderError('invalid_response')
}

export function cloudflareRegistrarDomain(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 254 || /[\s\p{C}/@\\?#:%]/u.test(value)) invalid()
  let name: string
  try {
    name = new URL('https://' + value).hostname.replace(/\.$/u, '')
  } catch {
    invalid()
  }
  const labels = name.split('.')
  if (name.length > 253 || labels.length < 2 || labels.some(label => !labelPattern.test(label)) ||
    !/[a-z]/u.test(labels.at(-1)!)) invalid()
  return name
}

export function isCloudflareRegistrarCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[^\x20-\x7e]/u.test(value)
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || value.trim() !== value) invalid()
  const normalized = instant(value)
  if (normalized.length !== 24) invalid()
  return normalized
}

function isStatus(value: unknown): value is CloudflareRegistrarStatus {
  return statuses.some(status => value === status)
}

function decodeRegistration(input: unknown): CloudflareRegistrarRegistration {
  const row = object(input)
  const {status, auto_renew: autoRenew, locked, privacy_mode: privacyMode} = row
  if (!isStatus(status) || typeof autoRenew !== 'boolean' || typeof locked !== 'boolean' ||
    (privacyMode !== 'off' && privacyMode !== 'redaction')) invalid()
  const pending = status === 'registration_pending' || status === 'transfer_pending'
  return {
    domainName: cloudflareRegistrarDomain(row.domain_name),
    createdAt: timestamp(row.created_at),
    expiresAt: row.expires_at === null && pending ? null : timestamp(row.expires_at),
    status, autoRenew, locked, privacyMode
  }
}

export async function readCloudflareRegistrar(manifest: Manifest, credentials: Record<string,string>,
  cursor?: string, fetcher: typeof fetch = fetch): Promise<{rows:CloudflareRegistrarRegistration[];nextCursor:string|null}> {
  if (manifest.id !== 'cloudflare' || !manifest.allowedOrigins.includes(origin)) throw new ProviderError('invalid_manifest')
  if (typeof credentials?.accountId !== 'string' || !/^[a-f\d]{32}$/iu.test(credentials.accountId)) {
    throw new ProviderError('invalid_credentials')
  }
  if (cursor !== undefined && !isCloudflareRegistrarCursor(cursor)) throw new ProviderError('unsupported_cursor')
  const query = new URLSearchParams({per_page:String(pageSize),sort_by:'name'})
  if (cursor !== undefined) query.set('cursor', cursor)
  const http = createProviderHttp(manifest, {
    auth:'bearer', origin, path:'/client/v4/accounts/{accountId}/registrar/registrations?' + query
  }, cloudflareCredentials(credentials), fetcher)

  const payload = object(await http.get())
  const {result} = payload
  if (payload.success !== true || !Array.isArray(payload.errors) || payload.errors.length ||
    !Array.isArray(result) || result.length > pageSize) invalid()
  const info = object(payload.result_info)
  const next = info.cursor
  if (!(info.count instanceof JsonNumber) || decimal(info.count,true) !== String(result.length) ||
    !(info.per_page instanceof JsonNumber) || decimal(info.per_page,true) !== String(pageSize) ||
    (next !== '' && (!isCloudflareRegistrarCursor(next) || next === cursor || result.length === 0))) invalid()

  const rows = result.map(decodeRegistration)
  if (new Set(rows.map(row => row.domainName)).size !== rows.length) invalid()
  return {rows,nextCursor:next === '' ? null : next}
}
