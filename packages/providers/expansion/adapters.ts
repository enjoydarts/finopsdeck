import {cloudAdapters,cloudSupplementalAdapters} from './cloud/adapters.ts'
import {commsAdapters} from './comms/adapters.ts'
import {aiAdapters,aiSupplementalAdapters} from './ai/adapters.ts'
import {saasAdapters} from './saas/adapters.ts'
import {nextCloudAdapters,nextCloudSupplementalAdapters} from './cloud-next/adapters.ts'
import {nextSearchAdapters,nextSearchSupplementalAdapters} from './search-next/adapters.ts'
import {nextSaasAdapters} from './saas-next/adapters.ts'
import {domainAdapters,domainSupplementalAdapters} from './domains/adapters.ts'
import {platformCloudAdapters,platformCloudSupplementalAdapters} from './cloud-platforms/adapters.ts'
import type {Adapter, SupplementalAdapter} from '../src/collectors.ts'

export const expansionAdapters = new Map<string,Adapter>([
  ...cloudAdapters,...commsAdapters,...aiAdapters,...saasAdapters,
  ...nextCloudAdapters,...nextSearchAdapters,...nextSaasAdapters,...domainAdapters,...platformCloudAdapters
])
export const expansionSupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ...cloudSupplementalAdapters,...aiSupplementalAdapters,
  ...nextCloudSupplementalAdapters,...nextSearchSupplementalAdapters,
  ...domainSupplementalAdapters,...platformCloudSupplementalAdapters
])
