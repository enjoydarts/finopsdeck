import { decimal, object, ProviderError } from '../../plugin-sdk/src/index.ts'
import { dimensionId } from './usage-quantities.ts'
import type { RawMetric } from './collectors.ts'

export function openaiSpendAlerts(row: Record<string,unknown>): RawMetric[] {
  if (row.object !== 'list' || row.has_more !== false || !Array.isArray(row.data)) throw new ProviderError('invalid_response')
  const seen = new Set<string>()
  return row.data.map((entry): RawMetric => {
    const alert = object(entry)
    const resourceId = dimensionId('alert',alert.id)
    if (seen.has(resourceId) || alert.object !== 'organization.spend_alert' || alert.interval !== 'month' || alert.currency !== 'USD') {
      throw new ProviderError('invalid_response')
    }
    seen.add(resourceId)
    return ['monthly_spend_alert',decimal(decimal(alert.threshold_amount,true) + 'e-2'),{resourceId,coverage:'resource',currency:'USD'}]
  })
}
