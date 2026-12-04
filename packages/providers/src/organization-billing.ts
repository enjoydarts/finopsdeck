import { aivenAdapter, collectAivenBilling } from '../aiven/adapter.ts'
import { clickHouseCloudAdapter, collectClickHouseCloudBilling } from '../clickhouse_cloud/adapter.ts'
import { datadogAdapter, collectDatadogBilling } from '../datadog/adapter.ts'
import { elasticCloudAdapter, collectElasticCloudBilling } from '../elastic_cloud/adapter.ts'
import { fastlyAdapter, collectFastlyBilling } from '../fastly/adapter.ts'
import { mongodbAtlasAdapter, collectMongoAtlasBilling } from '../mongodb_atlas/adapter.ts'
import { posthogAdapter } from '../posthog/adapter.ts'
import { collectPosthogBilling } from '../posthog/billing.ts'
import type { Adapter } from './collectors.ts'
import type { CollectionPage, Manifest } from '../../plugin-sdk/src/types.ts'

interface OrganizationBilling {
  adapter: Adapter
  collect(manifest: Manifest, credentials: Record<string,string>, now: string, fetcher: typeof fetch, date?: string,
    receivedAt?: () => string, cursor?: string): Promise<CollectionPage>
}

export const organizationBilling = new Map<string,OrganizationBilling>([
  ['aiven',{adapter:aivenAdapter,collect:collectAivenBilling}],
  ['clickhouse_cloud',{adapter:clickHouseCloudAdapter,collect:collectClickHouseCloudBilling}],
  ['datadog',{adapter:datadogAdapter,collect:collectDatadogBilling}],
  ['elastic_cloud',{adapter:elasticCloudAdapter,collect:collectElasticCloudBilling}],
  ['fastly',{adapter:fastlyAdapter,collect:collectFastlyBilling}],
  ['mongodb_atlas',{adapter:mongodbAtlasAdapter,collect:collectMongoAtlasBilling}],
  ['posthog',{adapter:posthogAdapter,collect:(manifest,credentials,now,fetcher,date,_receivedAt,cursor) =>
    collectPosthogBilling(manifest,credentials,now,fetcher,date,cursor)}]
])
