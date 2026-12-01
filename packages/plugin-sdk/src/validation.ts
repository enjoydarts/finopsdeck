import { metricUnits, ProviderError, type Manifest } from './types.ts'
import { ociUsageOrigins } from './oci-usage.ts'
import { datadogOrigins } from './datadog-sites.ts'
import { sumoLogicOrigins } from './sumologic-sites.ts'

const units = new Set(metricUnits)
const capabilities = new Set(['usage', 'quota', 'cost', 'balance', 'subscription'])
const kinds = new Set(['period_total', 'counter', 'gauge', 'balance', 'limit', 'cost'])
const currencies = new Set(Intl.supportedValuesOf('currency'))
const idPattern = /^[a-z][a-z0-9_]{0,63}$/
const unique = (values: readonly string[]) => new Set(values).size === values.length

export function validateManifests(manifests: readonly Manifest[]): void {
  function check(valid: boolean): asserts valid {
    if (!valid) throw new ProviderError('invalid_manifest')
  }
  try {
    check(unique(manifests.map(m => m.id)))
    for (const m of manifests) {
      check(idPattern.test(m.id) && !!m.name && !!m.category && m.version === '1.0.0' && m.sdkVersion === '1')
      check(m.verification === 'fixture_tested' && typeof m.synthetic === 'boolean')
      check(m.synthetic ? m.docsUrl === '' : new URL(m.docsUrl).protocol === 'https:')
      check(m.synthetic ? m.allowedOrigins.length === 0 : m.allowedOrigins.length >= 1 && unique(m.allowedOrigins) &&
        (m.id === 'oci' ? m.allowedOrigins.every(origin => ociUsageOrigins.includes(origin)) :
          m.id === 'datadog' ? m.allowedOrigins.every(origin => datadogOrigins.includes(origin)) :
            m.id === 'sumologic' ? m.allowedOrigins.every(origin => sumoLogicOrigins.includes(origin)) : m.allowedOrigins.length <= 4))
      check(m.allowedOrigins.every(origin => new URL(origin).origin === origin && origin.startsWith('https://')))
      check(m.capabilities.length > 0 && m.capabilities.every(c => capabilities.has(c)))
      const recommended = m.connections.filter(connection => connection.recommended)
      check(recommended.length === 1 && recommended[0]!.docsUrl === m.docsUrl && unique(m.connections.map(connection => connection.id)))
      check(unique(m.fields.map(f => f.id)))
      check(m.fields.every(f => /^[a-z][a-zA-Z0-9]*$/.test(f.id) && !!f.labelKey && ['secret','text'].includes(f.kind) &&
        typeof f.required === 'boolean' && (f.format === undefined || (f.format === 'pem' && f.kind === 'secret'))))
      for (const connection of m.connections) {
        check(idPattern.test(connection.id) && typeof connection.recommended === 'boolean' &&
          (m.synthetic ? connection.docsUrl === '' : new URL(connection.docsUrl).protocol === 'https:') &&
          ['read_only', 'broad', 'unknown'].includes(connection.risk) &&
          ['manual', 'api_key', 'api_token', 'basic', 'aws_sigv4', 'oci_signing_key', 'oauth_client_credentials'].includes(connection.kind) &&
          Array.isArray(connection.scopes) && unique(connection.fields.map(field => field.id)))
        check(connection.fields.every(field => typeof field.required === 'boolean' && m.fields.some(global =>
          field.id === global.id && field.kind === global.kind && field.labelKey === global.labelKey && field.format === global.format)))
      }
      for (const field of m.fields) {
        const matching = m.connections.flatMap(connection => connection.fields.filter(candidate => candidate.id === field.id))
        check(matching.length > 0 && field.required === (matching.length === m.connections.length && matching.every(candidate => candidate.required)))
      }
      check(m.metrics.length > 0 && unique(m.metrics.map(s => s.id)))
      check(m.metrics.every(s => s.id.startsWith(m.id + '.') && idPattern.test(s.id.slice(m.id.length + 1)) && units.has(s.unit) && kinds.has(s.kind)))
      check(m.jobs.length === 1 && (m.synthetic ? m.jobs[0]!.maxRequests === 0 :
        Number.isInteger(m.jobs[0]!.maxRequests) && m.jobs[0]!.maxRequests >= 1 && m.jobs[0]!.maxRequests <= (m.id === 'mailgun' ? 20 : 16)))
      const job = m.jobs[0]!
      check(idPattern.test(job.id) && Number.isSafeInteger(job.intervalSeconds) && Number.isSafeInteger(job.minIntervalSeconds))
      check(job.intervalSeconds >= job.minIntervalSeconds && job.minIntervalSeconds > 0 && job.capabilities.every(c => m.capabilities.includes(c)))
    }
  } catch {
    throw new ProviderError('invalid_manifest')
  }
}

// JSON.parse's source context preserves decimals and integers that Number cannot represent.
export class JsonNumber {
  readonly source: string
  constructor(source: string) { this.source = source }
}
export function parseLosslessJson(body: string, options: {rejectDuplicateKeys?:boolean} = {}): unknown {
  type Context = { source?: string }
  const result = JSON.parse(body, ((_key: string, value: unknown, context: Context) => {
    if (typeof value !== 'number') return value
    if (!context?.source) throw new ProviderError('invalid_response')
    return new JsonNumber(context.source)
  }) as Parameters<typeof JSON.parse>[1])
  if (options.rejectDuplicateKeys) {
    // Native parsing validated the grammar but retains only the final value for a repeated key.
    // In valid JSON only a member name is followed by a colon. Consume whole string tokens
    // so escaped quotation marks and braces inside a value cannot change the object scope.
    const objects: Set<string>[] = []
    for (const [token,quoted,colon] of body.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
      if (token === '{') objects.push(new Set())
      else if (token === '}') objects.pop()
      else if (colon) {
        const name: string = JSON.parse(quoted!)
        const keys = objects.at(-1)!
        if (keys.has(name)) throw new ProviderError('invalid_response')
        keys.add(name)
      }
    }
  }
  return result
}

export function decimal(value: unknown, count = false): string {
  const token = value instanceof JsonNumber ? value.source : value
  if (typeof token !== 'string' || token.length > 128) throw new ProviderError('invalid_response')
  const parts = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token)
  if (!parts) throw new ProviderError('invalid_response')
  const exponent = Number(parts[4] ?? '0')
  if (Math.abs(exponent) > 100) throw new ProviderError('invalid_response')
  const digits = parts[2]! + (parts[3] ?? '')
  const point = parts[2]!.length + exponent
  const whole = (point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0')).replace(/^0+(?=\d)/, '')
  const fraction = (point < 0 ? '0'.repeat(-point) + digits : digits.slice(point)).replace(/0+$/, '')
  const negative = parts[1] && (whole !== '0' || fraction)
  if (count && (negative || fraction)) throw new ProviderError('invalid_response')
  return (negative ? '-' : '') + whole + (fraction ? '.' + fraction : '')
}

export function object(value: unknown): Record<string,unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof JsonNumber) throw new ProviderError('invalid_response')
  return value as Record<string,unknown>
}

export function currency(value: unknown): string {
  if (typeof value !== 'string' || !currencies.has(value.toUpperCase())) throw new ProviderError('invalid_response')
  return value.toUpperCase()
}
export function instant(value: unknown, input = false): string {
  const code = input ? 'invalid_timestamp' : 'invalid_response'
  if (typeof value !== 'string') throw new ProviderError(code)
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(value)
  if (!parts || (input && parts[3] !== 'Z')) throw new ProviderError(code)
  const wall = Date.parse(parts[1] + 'Z')
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0,19) !== parts[1]) throw new ProviderError(code)
  const milliseconds = (parts[2] ?? '').padEnd(3,'0').slice(0,3)
  const time = Date.parse(parts[1] + '.' + milliseconds + parts[3])
  if (!Number.isFinite(time)) throw new ProviderError(code)
  return new Date(time).toISOString()
}

/** Operands must already be normalized by decimal(). */
export function combineDecimals(left: string, right: string, operation: 'add' | 'subtract'): string {
  const scale = Math.max(left.split('.')[1]?.length ?? 0, right.split('.')[1]?.length ?? 0)
  function scaled(value: string): bigint {
    const [whole, fraction = ''] = value.split('.')
    return BigInt(whole + fraction.padEnd(scale, '0'))
  }
  const result = scaled(left) + (operation === 'add' ? scaled(right) : -scaled(right))
  const magnitude = (result < 0n ? -result : result).toString().padStart(scale + 1, '0')
  const digits = scale ? magnitude.slice(0,-scale) + '.' + magnitude.slice(-scale) : magnitude
  return (result < 0n ? '-' : '') + digits
}
