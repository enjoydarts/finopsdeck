import { aivenAdapter, collectAivenBilling } from '../aiven/adapter.ts'
import { mongodbAtlasAdapter, collectMongoAtlasBilling } from '../mongodb_atlas/adapter.ts'
import { posthogAdapter } from '../posthog/adapter.ts'
import { collectPosthogBilling } from '../posthog/billing.ts'
import type { Adapter } from './collectors.ts'
import type { CollectionPage, Manifest } from '../../plugin-sdk/src/types.ts'

interface OrganizationBilling {
  adapter: Adapter
  collect(manifest: Manifest, credentials: Record<string,string>, now: string, fetcher: typeof fetch, date?: string): Promise<CollectionPage>
}

export const organizationBilling = new Map<string,OrganizationBilling>([
  ['aiven',{adapter:aivenAdapter,collect:collectAivenBilling}],
  ['mongodb_atlas',{adapter:mongodbAtlasAdapter,collect:collectMongoAtlasBilling}],
  ['posthog',{adapter:posthogAdapter,collect:collectPosthogBilling}]
])
