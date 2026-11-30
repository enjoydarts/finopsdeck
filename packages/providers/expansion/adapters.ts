import {cloudAdapters,cloudSupplementalAdapters} from './cloud/adapters.ts'
import {commsAdapters} from './comms/adapters.ts'
import {aiAdapters,aiSupplementalAdapters} from './ai/adapters.ts'
import {saasAdapters,saasSupplementalAdapters} from './saas/adapters.ts'
import type {Adapter, SupplementalAdapter} from '../src/collectors.ts'

export const expansionAdapters = new Map<string,Adapter>([...cloudAdapters,...commsAdapters,...aiAdapters,...saasAdapters])
export const expansionSupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ...cloudSupplementalAdapters,...aiSupplementalAdapters,...saasSupplementalAdapters
])
