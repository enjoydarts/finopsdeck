import { ProviderError } from './types.ts'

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

const dayMilliseconds = 86_400_000
const pacificCalendar = new Intl.DateTimeFormat('en-US', {
  timeZone:'America/Los_Angeles', calendar:'iso8601', numberingSystem:'latn',
  year:'numeric', month:'2-digit', day:'2-digit'
})

function pacificDate(time: number) {
  const parts = pacificCalendar.formatToParts(time)
  const year = parts.find(part => part.type === 'year')!.value.padStart(4,'0')
  const month = parts.find(part => part.type === 'month')!.value
  const day = parts.find(part => part.type === 'day')!.value
  return `${year}-${month}-${day}`
}

function pacificMidnight(utcMidnight: number) {
  const date = new Date(utcMidnight).toISOString().slice(0,10)
  // Modern Pacific midnights use these two offsets. Verify the civil date on
  // both sides before accepting one, including on a daylight-saving change.
  for (const hours of [7,8]) {
    const candidate = utcMidnight + hours * 3_600_000
    if (pacificDate(candidate) === date && pacificDate(candidate - 1) < date) {
      return new Date(candidate).toISOString()
    }
  }
  // Earlier local-mean time used a sub-hour offset.
  let lower = utcMidnight
  let upper = utcMidnight + dayMilliseconds
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2)
    if (pacificDate(middle) < date) lower = middle + 1
    else upper = middle
  }
  return new Date(lower).toISOString()
}

export function pacificDay(date: string) {
  const utcMidnight = Date.parse(date + 'T00:00:00.000Z')
  if (!Number.isFinite(utcMidnight) || new Date(utcMidnight).toISOString().slice(0,10) !== date) {
    throw new ProviderError('invalid_timestamp')
  }
  // Locate both civil midnights independently. Days spanning DST changes need not be 24 hours.
  return {date,periodStart:pacificMidnight(utcMidnight),periodEnd:pacificMidnight(utcMidnight + dayMilliseconds)}
}

export function previousPacificDay(asOf: string) {
  const time = Date.parse(asOf)
  if (!Number.isFinite(time)) throw new ProviderError('invalid_timestamp')
  const today = Date.parse(pacificDate(time) + 'T00:00:00.000Z')
  return pacificDay(new Date(today - dayMilliseconds).toISOString().slice(0,10))
}
