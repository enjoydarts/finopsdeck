import { currency, decimal, instant, object, previousUtcDay, ProviderError, utcCalendarMonth } from '../../plugin-sdk/src/index.ts'
import { addValue, dimensionId } from './usage-quantities.ts'
import { previousUtcMonth } from '../../plugin-sdk/src/time.ts'
import type { Adapter, RawMetric, ReadContext } from './collectors.ts'
import { bunnyDailyChartFields, bunnyDailyFields } from './platform-metrics.ts'

function fal(row: Record<string,unknown>): RawMetric[] {
  const credits = object(row.credits)
  const balance = decimal(credits.current_balance)
  if (balance.startsWith('-')) throw new ProviderError('invalid_response')
  return [['available_credits',balance,{currency:currency(credits.currency)}]]
}

function hetzner(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const server = object(row.server)
  if ('server/' + decimal(server.id,true) !== ctx.resourceId) throw new ProviderError('invalid_response')
  const metrics: RawMetric[] = []
  if (server.outgoing_traffic != null) metrics.push(['outbound_traffic_bytes',server.outgoing_traffic])
  metrics.push(['included_traffic_bytes',server.included_traffic])
  if (server.ingoing_traffic != null) metrics.push(['inbound_traffic_bytes',server.ingoing_traffic])
  return metrics
}

function bunny(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  return [
    ['daily_bandwidth_bytes',row.TotalBandwidthUsed,period],
    ['daily_requests_served',row.TotalRequestsServed,period],
    ...bunnyDailyFields.flatMap(([field,id]): RawMetric[] => row[field] == null ? [] : [[id,row[field],period]]),
    ...bunnyDailyChartFields.flatMap(([field,id]): RawMetric[] => {
      if (row[field] == null) return []
      const buckets = Object.entries(object(row[field]))
      if (!buckets.length) return []
      let total = 0n
      for (const [date,value] of buckets) {
        const timestamp = instant(/^\d{4}-\d\d-\d\d$/.test(date) ? date + 'T00:00:00Z' : date)
        if (timestamp < period.periodStart || timestamp >= period.periodEnd) throw new ProviderError('invalid_response')
        total += BigInt(decimal(value,true))
      }
      return [[id,total.toString(),period]]
    })
  ]
}

function moneyInNanos(money: Record<string,unknown>): bigint {
  // The numeric fields use Protocol Buffer scalar defaults when omitted.
  const unitsText = decimal(money.units ?? '0')
  const nanosText = decimal(money.nanos ?? '0')
  if (unitsText.includes('.') || nanosText.includes('.')) throw new ProviderError('invalid_response')
  const units = BigInt(unitsText)
  const nanos = BigInt(nanosText)
  if (units < -9_223_372_036_854_775_808n || units > 9_223_372_036_854_775_807n ||
      nanos < -999_999_999n || nanos > 999_999_999n || units * nanos < 0n) throw new ProviderError('invalid_response')
  return units * 1_000_000_000n + nanos
}

function scaleway(row: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  // A full page does not establish that the API included all consumption lines.
  if (!Array.isArray(row.consumptions) || row.consumptions.length > 100 ||
      decimal(row.total_count,true) !== String(row.consumptions.length)) throw new ProviderError('invalid_response')
  const period = utcCalendarMonth(ctx.asOf)
  const providerUpdatedAt = row.updated_at == null ? undefined : instant(row.updated_at)
  const totals = new Map<string,bigint>()
  const quantities = new Map<string,string>()
  for (const entry of row.consumptions) {
    const consumption = object(entry)
    if (typeof consumption.consumer_id !== 'string' ||
        'organization/' + consumption.consumer_id.toLowerCase() !== ctx.resourceId) throw new ProviderError('invalid_response')
    if (consumption.billed_quantity != null) addValue(quantities,dimensionId(ctx.resourceId,consumption.sku,consumption.unit),consumption.billed_quantity)
    const money = object(consumption.value)
    const code = currency(money.currency_code)
    totals.set(code, (totals.get(code) ?? 0n) + moneyInNanos(money))
  }
  const points: RawMetric[] = [...totals].map(([code,nanos]) => ['current_month_consumption',decimal(nanos.toString() + 'e-9'),{
    ...period,currency:code,providerUpdatedAt
  }])
  for (const [resourceId,quantity] of quantities) points.push(['current_month_billed_quantity',quantity,{...period,providerUpdatedAt,resourceId,coverage:'resource'}])
  if (totals.size === 1 && row.total_discount_untaxed_value != null) {
    points.push(['current_month_discount',row.total_discount_untaxed_value,{...period,currency:[...totals.keys()][0],providerUpdatedAt}])
  }
  return points
}

export function scalewayTaxes(row: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.taxes) || decimal(row.total_count,true) !== String(row.taxes.length)) throw new ProviderError('invalid_response')
  const totals = new Map<string,string>()
  for (const entry of row.taxes) {
    const tax = object(entry)
    addValue(totals,currency(tax.currency),tax.total_tax_value)
  }
  const providerUpdatedAt = row.updated_at == null ? undefined : instant(row.updated_at)
  return [...totals].map(([code,total]) => ['current_month_tax',total,{...utcCalendarMonth(ctx.asOf),currency:code,providerUpdatedAt}])
}

export function scalewayInvoices(row: Record<string,unknown>,ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(row.invoices)) throw new ProviderError('invalid_response')
  const period = previousUtcMonth(ctx.asOf)
  const seen = new Set<string>()
  return row.invoices.flatMap((entry): RawMetric[] => {
    const invoice = object(entry)
    if (typeof invoice.organization_id !== 'string' || 'organization/' + invoice.organization_id.toLowerCase() !== ctx.resourceId) throw new ProviderError('invalid_response')
    if (invoice.billing_period == null || invoice.issued_date == null) return []
    const month = typeof invoice.billing_period === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(invoice.billing_period)
      ? invoice.billing_period : instant(invoice.billing_period).slice(0,7)
    if (month !== period.periodStart.slice(0,7)) return []
    const resourceId = dimensionId(ctx.resourceId,'invoice',invoice.id)
    if (seen.has(resourceId)) throw new ProviderError('invalid_response')
    seen.add(resourceId)
    const details = {...period,resourceId,coverage:'resource' as const,providerUpdatedAt:instant(invoice.issued_date)}
    return [['total_taxed','invoice_taxed_total'],['total_untaxed','invoice_untaxed_total'],['total_tax','invoice_tax'],
      ['total_discount','invoice_discount'],['total_undiscount','invoice_before_discount']].flatMap(([field,id]): RawMetric[] => {
      if (invoice[field!] == null) return []
      const money = object(invoice[field!])
      return [[id!,decimal(moneyInNanos(money).toString() + 'e-9'),{...details,currency:currency(money.currency_code)}]]
    })
  })
}

export const cloudCdnAdapters: readonly (readonly [string, Adapter])[] = [
  ['fal', {path:'/v1/account/billing?expand=credits', auth:'key', decode:fal}],
  ['hetzner', {path:'/v1/servers/{serverId}', auth:'bearer', decode:hetzner,
    resourceId:credentials => 'server/' + credentials.serverId}],
  ['bunny', {path:'/statistics?loadBandwidthUsed=true&loadRequestsServed=true&loadOriginTraffic=true&loadOriginResponseTimes=true&loadOriginShieldBandwidth=true&loadErrors=true', auth:'accesskey',
    window:'previous_utc_day_inclusive', history:'day', decode:bunny}],
  ['scaleway', {path:'/billing/v2beta1/consumptions?organization_id={organizationUuid}&page=1&page_size=100', auth:'x-auth-token',
    window:'current_utc_billing_month', history:'month', decode:scaleway,
    resourceId:credentials => 'organization/' + credentials.organizationUuid!.toLowerCase()}]
]
