// The API exposes db_request_limit as an integer. Only this field and these exact
// encodings are candidates for an unlimited monthly command allowance.
export function isUpstashCommandUpperBound(metricId: string, value: string | null): boolean {
  return metricId === 'upstash.request_limit' && (value === '9223372036854775807' || value === '9223372036854775808');
}
