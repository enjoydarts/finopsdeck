import {decimal, JsonNumber, object, ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {posthogHistoryMeters} from './history-meters.ts'

function invalid(): never { throw new ProviderError('invalid_response') }

function usageType(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(value) || value === 'other') invalid()
  return value
}

function breakdown(row: Record<string,unknown>, projects: boolean) {
  const value = row.breakdown_value
  if (!projects) {
    if (row.breakdown_type !== 'type' || (Array.isArray(value) && value.length !== 1)) invalid()
    return {meter:usageType(Array.isArray(value) ? value[0] : value)}
  }
  if (row.breakdown_type !== 'multiple' || !Array.isArray(value) || value.length !== 2) invalid()
  const id = value[1] instanceof JsonNumber ? value[1].source : value[1]
  if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id)) invalid()
  return {meter:usageType(value[0]),projectId:'project/' + id}
}

function dollars(cents: string) {
  const [whole,fraction = ''] = cents.split('.')
  const digits = whole!.padStart(3,'0')
  const remainder = (digits.slice(-2) + fraction).replace(/0+$/,'')
  return digits.slice(0,-2) + (remainder ? '.' + remainder : '')
}

export function readPosthogDailyUsage(
  rows: readonly unknown[], periodStart: string, periodEnd: string, projects: boolean
): RawMetric[] {
  const reportedDate = periodStart.slice(0,10)
  const seen = new Set<string>()
  const metrics: RawMetric[] = []
  for (const entry of rows) {
    const row = object(entry)
    const {meter,projectId} = breakdown(row,projects)
    const identity = (projectId ?? '') + '/' + meter
    if (seen.has(identity)) invalid()
    seen.add(identity)
    const {data = [],dates = []} = row
    if (!Array.isArray(data) || !Array.isArray(dates) || dates.length !== data.length || data.length > 1) invalid()
    if (!data.length) continue
    if (dates[0] !== reportedDate) invalid()

    const definition = posthogHistoryMeters.get(meter)
    const integer = definition && ['count','rows','requests','emails'].includes(definition.unit)
    const value = decimal(data[0],integer)
    if (value.startsWith('-')) invalid()
    if (!definition) continue
    const resourceId = projectId ?? definition.productResourceId ?? 'usage/' + meter
    const details = {resourceId,periodStart,periodEnd,reportedDate,unit:definition.unit}
    metrics.push(definition.usdCents
      ? [definition.key,dollars(value),{...details,currency:'USD'}]
      : [definition.key,value,details])
  }
  return metrics
}
