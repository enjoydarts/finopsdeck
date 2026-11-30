import { decimal, instant, object, ProviderError } from '../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, SupplementalAdapter } from '../src/collectors.ts'
import { dimensionId } from '../src/usage-quantities.ts'

const usd = {currency:'USD'} as const
const estimatedUsd = {...usd,quality:'estimated'} as const
const ledgerPageSize = 100
const ledgerMaxPages = 7
export const vultrRequestBudget = ledgerMaxPages + 2

export const vultrAccount: Adapter = {
  path:'/v2/account', auth:'bearer', decode(payload) {
    const account = object(payload.account)
    const metrics: RawMetric[] = []
    if (account.balance != null) metrics.push(['account_balance',account.balance,usd])
    if (account.pending_charges != null) metrics.push(['pending_charges',account.pending_charges,estimatedUsd])
    return metrics
  }
}

const vultrLedger: SupplementalAdapter = {
  path:'/v2/billing/history?per_page=' + ledgerPageSize, auth:'bearer', pageParameter:'cursor',
  pagination:{maxRequests:ledgerMaxPages,async read(http) {
    const entries: unknown[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    let total: number | undefined
    for (let page = 0; page < ledgerMaxPages; page++) {
      const payload = object(await http.get(cursor))
      const meta = object(payload.meta)
      const next = object(meta.links).next
      const pageTotal = Number(decimal(meta.total,true))
      const rows = payload.billing_history
      total ??= pageTotal
      if (total > ledgerPageSize * ledgerMaxPages || pageTotal !== total || !Array.isArray(rows) ||
          rows.length > ledgerPageSize || entries.length + rows.length > total || typeof next !== 'string') {
        throw new ProviderError('invalid_response')
      }
      entries.push(...rows)
      if (next === '' && entries.length === total) return {billing_history:entries}
      if (entries.length === total || !rows.length || !/^[\x21-\x7e]{1,2048}$/.test(next) || seen.has(next)) {
        throw new ProviderError('invalid_response')
      }
      seen.add(next)
      cursor = next
    }
    throw new ProviderError('invalid_response')
  }},
  decode(payload,ctx) {
    if (!Array.isArray(payload.billing_history)) throw new ProviderError('invalid_response')
    const seen = new Set<string>()
    return payload.billing_history.flatMap((entry): RawMetric[] => {
      const row = object(entry)
      if (typeof row.type !== 'string' || !row.type) throw new ProviderError('invalid_response')
      if (row.type !== 'invoice') return []
      const issued = instant(row.date)
      const resourceId = dimensionId('invoice',decimal(row.id,true))
      if (issued > ctx.asOf || seen.has(resourceId)) throw new ProviderError('invalid_response')
      seen.add(resourceId)
      const total = decimal(row.amount)
      return [['invoice_total',total,{...usd,resourceId,coverage:'resource',providerUpdatedAt:issued,
        reportedDate:issued.slice(0,10),costEvidence:{billedCost:total}}]]
    })
  }
}

function epochSeconds(value: unknown): string {
  const parsed = Number(decimal(value,true))
  if (!Number.isSafeInteger(parsed) || parsed > 253402300799) throw new ProviderError('invalid_response')
  return new Date(parsed * 1000).toISOString()
}

const bandwidthFields = [
  ['current_month_inbound_gb','gb_in'],['current_month_outbound_gb','gb_out'],
  ['instance_bandwidth_credits_gb','instance_bandwidth_credits'],['free_bandwidth_credits_gb','free_bandwidth_credits'],
  ['purchased_bandwidth_credits_gb','purchased_bandwidth_credits']
] as const

function bandwidthMetrics(row: Record<string,unknown>, details: NonNullable<RawMetric[2]>): RawMetric[] {
  // Keep the native GB values and the provider's measured window as reported.
  return bandwidthFields.flatMap(([key,field]): RawMetric[] =>
    row[field] == null ? [] : [[key,decimal(row[field],true),details]])
}

const vultrBandwidth: SupplementalAdapter = {
  path:'/v2/account/bandwidth', auth:'bearer', decode(payload,ctx) {
    const current = object(object(payload.bandwidth).current_month_to_date)
    const periodStart = epochSeconds(current.timestamp_start)
    const periodEnd = epochSeconds(current.timestamp_end)
    if (periodStart > periodEnd || periodEnd > ctx.asOf) throw new ProviderError('invalid_response')
    const details = periodStart === periodEnd ? {providerUpdatedAt:periodEnd} : {periodStart,periodEnd,providerUpdatedAt:periodEnd}
    return bandwidthMetrics(current,details)
  },
  decodeSnapshotArchive(payload) {
    const bandwidth = object(payload.bandwidth)
    const periodEnd = epochSeconds(object(bandwidth.current_month_to_date).timestamp_start)
    try {
      const previous = object(bandwidth.previous_month)
      const periodStart = epochSeconds(previous.timestamp_start)
      const measuredEnd = epochSeconds(previous.timestamp_end)
      // The vendor examples end the previous cycle either on its last second or at the next start.
      if (periodStart >= measuredEnd || (measuredEnd !== periodEnd && Date.parse(periodEnd) - Date.parse(measuredEnd) !== 1000)) return []
      return bandwidthMetrics(previous,{periodStart,periodEnd,providerUpdatedAt:measuredEnd})
    } catch (cause) {
      if (!(cause instanceof ProviderError) || cause.code !== 'invalid_response') throw cause
      return []
    }
  }
}

export const vultrReports = [vultrLedger,vultrBandwidth]
