const day = 86_400_000;

/** An observation is stale once it is more than 24 hours old. */
export function isStaleObservation(observedAt: string, now: number): boolean {
  return now - Date.parse(observedAt) > day;
}

/** Compare UTC reporting dates. Friday's reference rate still covers Monday. */
export function isStaleReferenceRate(rateDate: string, asOfDate?: string): boolean {
  return Boolean(asOfDate && Date.parse(asOfDate) - Date.parse(rateDate) > 3 * day);
}
