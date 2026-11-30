export function previousUtcDay(asOf: string) {
  const end = asOf.slice(0,10) + 'T00:00:00.000Z'
  return {periodStart:new Date(Date.parse(end) - 86_400_000).toISOString(), periodEnd:end}
}

export function utcCalendarMonth(reference: string) {
  const start = new Date(reference.slice(0,7) + '-01T00:00:00.000Z')
  const end = new Date(start)
  end.setUTCMonth(start.getUTCMonth() + 1)
  return {periodStart:start.toISOString(), periodEnd:end.toISOString()}
}

export function previousUtcMonth(asOf: string) {
  const startOfCurrentMonth = Date.parse(utcCalendarMonth(asOf).periodStart)
  return utcCalendarMonth(new Date(startOfCurrentMonth - 1).toISOString())
}

export function previousEstDay(asOf: string) {
  const date = new Date(Date.parse(asOf) - 5 * 3_600_000).toISOString()
  const {periodStart, periodEnd} = previousUtcDay(date)
  return {
    date:periodStart.slice(0,10),
    periodStart:periodStart.slice(0,10) + 'T05:00:00.000Z',
    periodEnd:periodEnd.slice(0,10) + 'T05:00:00.000Z'
  }
}
