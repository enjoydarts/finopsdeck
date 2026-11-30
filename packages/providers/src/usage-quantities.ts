import { combineDecimals, decimal, ProviderError } from '../../plugin-sdk/src/index.ts'

/** Keep provider-defined quantities separate when their SKU, offer or native unit differs. */
export function dimensionId(prefix: string, ...parts: unknown[]): string {
  const segments = parts.map(part => {
    if (typeof part !== 'string' || !part || part.length > 1024 || /[\x00-\x1f\x7f]/.test(part)) {
      throw new ProviderError('invalid_response')
    }
    return encodeURIComponent(part)
  })
  return [prefix,...segments].join('/')
}
export function addValue(totals: Map<string,string>, key: string, value: unknown) {
  totals.set(key,combineDecimals(totals.get(key) ?? '0',decimal(value),'add'))
}
export function nonnegative(value: unknown): string {
  const normalized = decimal(value)
  if (normalized.startsWith('-')) throw new ProviderError('invalid_response')
  return normalized
}
export function headroom(limit: string, used: string): string {
  const difference = combineDecimals(limit,used,'subtract')
  return difference.startsWith('-') ? '0' : difference
}
