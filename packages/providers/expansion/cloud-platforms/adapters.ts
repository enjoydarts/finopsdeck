import {hanzoBalance} from '../../hanzo/adapter.ts'
import {aircloudBalance,aircloudReports} from '../../aircloud/adapter.ts'
import {matmulBilling,matmulReports} from '../../matmul_cloud/adapter.ts'
import { northflankCredits, northflankInvoices, northflankUsage } from '../../northflank/adapter.ts'
import { herokuCredits, herokuInvoices } from '../../heroku/adapter.ts'
import {getblockAdapter} from '../../getblock/adapter.ts'
import type { Adapter, SupplementalAdapter } from '../../src/collectors.ts'

export const platformCloudAdapters: readonly (readonly [string, Adapter])[] = [
  ['heroku',herokuInvoices],
  ['northflank',northflankUsage],
  ['matmul_cloud',matmulBilling],
  ['aircloud',aircloudBalance],
  ['getblock',getblockAdapter],
  ['hanzo',hanzoBalance]
]

export const platformCloudSupplementalAdapters: readonly (readonly [string, readonly SupplementalAdapter[]])[] = [
  ['matmul_cloud',matmulReports],
  ['heroku',[herokuCredits]],
  ['northflank',[northflankCredits,northflankInvoices]],
  ['aircloud',aircloudReports]
]
