import type { Adapter, SupplementalAdapter } from '../../src/collectors.ts'
import { civoQuota, civoReports } from '../../civo/adapter.ts'
import { hostingerSubscriptionAdapter } from '../../hostinger/adapter.ts'
import { leasewebInvoices } from '../../leaseweb/adapter.ts'
import { linodeAccount } from '../../linode/adapter.ts'
import { upcloudCurrentSummary, upcloudReports } from '../../upcloud/adapter.ts'
import { vultrAccount, vultrReports } from '../../vultr/adapter.ts'

export const cloudAdapters: readonly (readonly [string, Adapter])[] = [
  ['vultr',vultrAccount],
  ['linode',linodeAccount],
  ['upcloud',upcloudCurrentSummary],
  ['leaseweb',leasewebInvoices],
  ['civo',civoQuota],
  ['hostinger',hostingerSubscriptionAdapter]
]

export const cloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['vultr',vultrReports],
  ['upcloud',upcloudReports],
  ['civo',civoReports]
]
