import { platformSupplemental } from './platform-supplemental.ts'
import { prioritySupplemental } from './priority-supplemental.ts'
import { serviceSupplemental } from './service-supplemental.ts'
import { mailAccountSupplemental } from './mail-account-supplemental.ts'
import { serviceHistorySupplemental } from './service-history.ts'
import type { SupplementalAdapter } from './collectors.ts'

export const supplementalAdapters = new Map<string,readonly SupplementalAdapter[]>([
  ...platformSupplemental, ...prioritySupplemental, ...serviceSupplemental, ...mailAccountSupplemental
])

for (const [id, reports] of serviceHistorySupplemental) {
  supplementalAdapters.set(id, [...(supplementalAdapters.get(id) ?? []), ...reports])
}
