export function previousUtcDay(asOf: string) {
  const end = asOf.slice(0,10) + 'T00:00:00.000Z'
  return {periodStart:new Date(Date.parse(end) - 86_400_000).toISOString(), periodEnd:end}
}
