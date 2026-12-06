export * from './public.ts'
export { ProviderError, type CollectionPage, type CollectionResource, type ProviderErrorCode } from '../../plugin-sdk/src/types.ts'
export { cloudflareAccountMetricIds } from '../cloudflare/finops.ts'
import { createProviderHttp, instant, object, pacificDay, ProviderError, validateCredentials, type CollectionPage, type ProviderContext, type ProviderObservation, type ProviderPlugin } from '../../plugin-sdk/src/index.ts'
import { cloudflarePlugin, collectCloudflarePage, collectCloudflareHistorical } from '../cloudflare/adapter.ts'
import { collectAwsFreeTier } from '../aws/adapter.ts'
import { collectOciUsage } from '../oci/adapter.ts'
import { collectOpenAIPage } from '../openai/collection.ts'
import { collectAnthropicHistory, collectAnthropicSnapshot } from '../anthropic/collection.ts'
import { collectOpenRouterReports } from '../openrouter/collection.ts'
import { findProvider } from './catalog.ts'
import type {ProviderSyncRequest} from '../../plugin-sdk/src/metric-definitions.ts'
export type {ProviderSyncRequest} from '../../plugin-sdk/src/metric-definitions.ts'
import { adapters, observations, type Adapter } from './collectors.ts'
import { isCostObservation } from './observations.ts'
import { organizationBilling } from './organization-billing.ts'
import { expansionAdapters } from '../expansion/adapters.ts'
import { collectReports, type CollectionReport } from './collection-reports.ts'
import {collectNeonAccountPage,collectNeonResourcePage,neonAccountCredentials,neonHistoryFloor} from './neon-account.ts'
export {collectNeonFreeOrganization,collectNeonResourcePage,listNeonResources,neonPageSize,neonSnapshotBatchSize} from './neon-account.ts'
import {collectQdrantAccountPage,collectQdrantAccountReports,qdrantResourceManifest} from './qdrant-account.ts'
export {listQdrantResources,collectQdrantResourcePage,collectQdrantAccountReports,qdrantPageSize} from './qdrant-account.ts'
import {collectSupabaseAccountPage,supabaseResourceManifest} from './supabase-account.ts'
export {collectSupabaseResourcePage,listSupabaseResourcePage,listSupabaseResources,supabasePageSize} from './supabase-account.ts'
import {collectUpstashAccountPage,collectUpstashAccountResourcePage,readUpstashSnapshotSources,upstashPageSize,
  upstashHistoryDays,upstashResourceManifest} from './upstash-account.ts'
export {listUpstashResources,collectUpstashResourcePage,listUpstashAccountResources,collectUpstashAccountResourcePage,
  upstashResourcePrefixes,upstashPageSize} from './upstash-account.ts'
export {collectUpstashProductStats} from './upstash-products.ts'
export {listSentryResources,collectSentryResourcePage,collectSentryAccountReports,sentryPageSize,
  listHetznerResources,collectHetznerResourcePage,hetznerPageSize} from './project-resources.ts'
export {listPostmarkResources,collectPostmarkResourcePage,postmarkPageSize} from './postmark-account.ts'
import {collectCloudinaryAccount} from './cloudinary-account.ts'
import {cloudinaryAdmin,cloudinaryHistoryFloor} from '../cloudinary/admin.ts'
import {collectPostmarkAccountPage,collectPostmarkServerPage} from './postmark-account.ts'
import {collectBrevoPage} from '../brevo/adapter.ts'
import {collectResendPage} from '../resend/adapter.ts'
import {collectDeepseekPage} from '../deepseek/adapter.ts'
import {collectMoonshotPage} from '../moonshot/adapter.ts'
import {mistralStandardInventory} from '../mistral/standard-inventory.ts'
import {collectSiliconflowPage} from '../siliconflow/adapter.ts'
import {collectAlgoliaPage} from '../algolia/adapter.ts'
import {collectSendGridPage,sendGridLatestDate} from '../sendgrid/adapter.ts'
import {collectMailtrapPage,mailtrapReportingDate} from '../mailtrap/adapter.ts'
import {collectCloudConvertPage} from '../cloudconvert/adapter.ts'
import {collectConvertapiPage,convertapiHistoryFloor,convertapiReportingDate} from '../convertapi/adapter.ts'
import {collectPdfcoPage} from '../pdfco/adapter.ts'
import {collectBannerbearPage} from '../bannerbear/adapter.ts'
import {collectBitlyPage} from '../bitly/adapter.ts'
import {collectPdfshiftPage} from '../pdfshift/adapter.ts'
import {collectComputeNetworkPage} from '../compute_network/adapter.ts'
import {collectGetblockPage} from '../getblock/adapter.ts'
import {collectScraperapiPage} from '../scraperapi/adapter.ts'
import {collectScrapingAntPage} from '../scrapingant/adapter.ts'
import {collectScrapingBeePage} from '../scrapingbee/adapter.ts'
import {collectSearchApiPage,searchApiHistoryFloor,searchApiLatestDate} from '../searchapi/adapter.ts'
import {collectSerpapiPage} from '../serpapi/adapter.ts'
import {collectSerpexPage} from '../serpex/adapter.ts'
import {collectFirecrawlPage,firecrawlHistoryFloor,firecrawlLatestDate} from '../firecrawl/adapter.ts'
import {collectTavilyPage,tavilyLatestDate} from '../tavily/adapter.ts'
import {collectBrowserStackPage} from '../browserstack/adapter.ts'
import {collectSauceLabsPage} from '../saucelabs/adapter.ts'
import {collectPagerdutyPage,pagerdutyLatestDate} from '../pagerduty/adapter.ts'
import {collectDynadotPage,dynadotReportingDate} from '../dynadot/adapter.ts'
import {collectNameSiloPage,nameSiloReportingDate} from '../namesilo/adapter.ts'
import {collectAimlapiPage} from '../aimlapi/adapter.ts'
import {collectBulkSmsPage} from '../bulksms/adapter.ts'
import {algoliaHistoryFloor} from '../algolia/definition.ts'
import {collectSegmentPage} from '../segment/adapter.ts'
import {collectSumologicPage} from '../sumologic/adapter.ts'
import {aiAccountOrigins,moonshotHistoryFloor,moonshotReportingDay} from '../../plugin-sdk/src/ai-account-reads.ts'
import {collectProjectInventoryPage,usesProjectInventory} from './project-resources.ts'
import { supplementalAdapters } from './supplemental-adapters.ts'
import {collectTursoInventoryPage,tursoResourceManifest} from './turso-account.ts'
import {applyTursoSubscription} from '../turso/adapter.ts'
import {collectGandi} from '../gandi/adapter.ts'
import {collectGitlabPage} from '../gitlab/adapter.ts'
export {gitlabNamespaceBatchSize,listGitlabResources,collectGitlabResourcePage} from '../gitlab/adapter.ts'
import {collectCircleCIPage} from '../circleci/adapter.ts'
import {collectCivoSnapshot} from '../civo/adapter.ts'
import {collectDataForSeoPage,dataForSeoHistoryFloor} from '../dataforseo/adapter.ts'
import {collectNanogptPage} from '../nanogpt/adapter.ts'
import {collectHanzoPage} from '../hanzo/adapter.ts'
export {collectDataForSeoAccount,collectDataForSeoResource,dataForSeoPrefix,listDataForSeoResources} from '../dataforseo/adapter.ts'
import {collectTelnyxPage} from '../telnyx/adapter.ts'
import {collectPlivoPage} from '../plivo/adapter.ts'
import {collectBirdPage} from '../bird/adapter.ts'
export {collectTelnyxAccountReports,collectTelnyxResourcePage,listTelnyxResources,telnyxBatchSize,telnyxInventoryPrefixes,telnyxHistoryPrefixes,
  telnyxCollectionPrefixes} from '../telnyx/adapter.ts'
import {collectMailgun,mailgunHistoryFloor} from '../mailgun/adapter.ts'
import {collectMailersendPage} from '../mailersend/adapter.ts'
export {mailersendBatchSize,listMailersendResources,collectMailersendResourcePage,collectMailersendAccountReports} from '../mailersend/adapter.ts'
import {collectHetznerPage} from '../hetzner/adapter.ts'
export {hetznerInventoryPrefixes} from '../hetzner/adapter.ts'
import {collectHostingerPage} from '../hostinger/adapter.ts'
export {hostingerBatchSize,listHostingerResources,collectHostingerAccountReports,collectHostingerResourcePage} from '../hostinger/adapter.ts'
import {collectBunnyPage} from '../bunny/account.ts'
export {bunnyPageSize,collectBunnyAccountReports,collectBunnyResourcePage,listBunnyResources} from '../bunny/account.ts'
import {collectGitHubBilling,githubHistoryFloor} from '../github/collection.ts'
import {collectLinodeSnapshot} from '../linode/adapter.ts'
import {upcloudHistoryFloor,upcloudNetworkUsage} from '../upcloud/adapter.ts'
import {collectLeasewebInvoices} from '../leaseweb/adapter.ts'
import {atlasBalance} from '../atlas_cloud/adapter.ts'
import {brightdataStatus} from '../brightdata/adapter.ts'
import {twilioBillingGroupUsage} from '../twilio/adapter.ts'
import {supabaseProjectRefresh} from '../supabase/adapter.ts'
import {collectVercelBilling} from '../vercel/billing.ts'
export {collectTursoAccountReports,collectTursoResourcePage,listTursoResources,tursoPageSize} from './turso-account.ts'

function resourceFor(id: string, credentials: Record<string,string>) {
  if (id === 'github') return 'organization/' + credentials.organization!.toLowerCase()
  if (id === 'neon' || id === 'sentry') return 'project/' + credentials.projectId
  if (credentials.databaseId) return 'redis/' + credentials.databaseId
  return 'account'
}

function providerAdapter(id: string) {
  return organizationBilling.get(id)?.adapter ?? expansionAdapters.get(id) ?? adapters.get(id)
}

function reportEnabled(report: Adapter, credentials: Readonly<Record<string,string>>) {
  if (report.source?.startsWith('twilio-')) {
    return (report === twilioBillingGroupUsage) === Boolean(credentials.billingGroupId)
  }
  if (report.source === 'fal-organization-usage') return credentials.falReportScope === 'organization'
  if (report.source === 'fal-model-analytics') return Boolean(credentials.falModelEndpoints)
  if (report.source === 'fal-serverless-analytics') return Boolean(credentials.falServerlessEndpoints)
  return true
}

export function findPlugin(id: string): ProviderPlugin | undefined {
  const manifest = findProvider(id)
  if (!manifest) return undefined
  if (id === 'cloudflare') return cloudflarePlugin(manifest)
  const adapter = providerAdapter(id)
  if (!manifest.synthetic && !adapter) throw new ProviderError('invalid_manifest')
  async function snapshot(ctx: ProviderContext) {
    const billingCurrency=id!=='moonshot'?ctx.billingCurrency:ctx.http.origin===aiAccountOrigins.moonshot[0]?'USD':
      ctx.http.origin===aiAccountOrigins.moonshot[1]?'CNY':undefined
    const read = {manifest:manifest!,asOf:instant(ctx.now,true),resourceId:ctx.resourceId,billingCurrency}
    if (manifest!.synthetic) return observations(read, [['sample_balance','42.50',{currency:'USD'}]])
    const payload = await (adapter!.pagination ? adapter!.pagination.read(ctx.http,ctx.now) : ctx.http.get())
    const metrics = adapter!.decodeResponse ? adapter!.decodeResponse(payload,read) : adapter!.decode(object(payload),read)
    return metrics.length === 0 && (adapter!.allowEmpty || id === 'oci' || organizationBilling.has(id)) ? [] : observations(read,metrics)
  }
  return {
    manifest,
    async validate(ctx) {
      await snapshot(ctx)
      return {ok:true}
    },
    async discover(ctx, cursor) {
      if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
      const observed = await snapshot(ctx)
      const capabilities = manifest.capabilities.filter(cap => observed.some(row => {
        if (cap === 'balance') return row.kind === 'balance'
        if (cap === 'cost') return isCostObservation(row)
        if (cap === 'quota') return row.kind === 'limit'
        if (id === 'scaleway') return row.metricId === 'scaleway.current_month_billed_quantity'
        return !isCostObservation(row) && ['counter','period_total','gauge'].includes(row.kind)
      }))
      return {capabilities, resources:observed.length ? [{id:ctx.resourceId, coverage:observed[0]!.coverage}] : []}
    },
    async collect(ctx, jobId, cursor) {
      if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
      if (jobId !== manifest.jobs[0]!.id) throw new ProviderError('invalid_manifest')
      return {observations:await snapshot(ctx)}
    }
  }
}

/** Collect one snapshot page using only the provider's reviewed route. */
export async function collectProviderPage(id: string, credentials: Record<string,string>, asOf: string, cursor?: string,
  fetcher: typeof fetch = fetch, receivedAt?: () => string, verifiedGitHubOrganizationId?: string,
  sourceRetryAt?: Readonly<Record<string,number>>): Promise<CollectionPage> {
  const plugin = findPlugin(id)
  if (!plugin) throw new ProviderError('unknown_provider')
  const now = instant(asOf,true)
  if (id === 'mistral' && credentials.mistralScope === 'standard') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    validateCredentials(plugin.manifest,credentials)
    const reports = mistralStandardInventory.map(adapter=>({adapter,asOf:now,resourceId:'standard',receivedAt}))
    return collectReports(plugin.manifest,credentials,reports,fetcher)
  }
  if (id === 'vercel') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectVercelBilling(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id==='getblock') return collectGetblockPage(plugin.manifest,credentials,now,fetcher,receivedAt,cursor)
  if (id==='firecrawl') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectFirecrawlPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id==='serpex') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectSerpexPage(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id==='searchapi'||id==='serpapi') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return id==='searchapi'?collectSearchApiPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt):
      collectSerpapiPage(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id==='scraperapi') return collectScraperapiPage(plugin.manifest,credentials,now,fetcher,receivedAt,cursor)
  if (id==='scrapingant'||id==='scrapingbee') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return id==='scrapingant'?collectScrapingAntPage(plugin.manifest,credentials,now,fetcher,receivedAt):
      collectScrapingBeePage(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id==='compute_network'||id==='tavily') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return id==='compute_network'?collectComputeNetworkPage(plugin.manifest,credentials,now,fetcher,receivedAt):
      collectTavilyPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id==='bitly') return collectBitlyPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt,cursor)
  if (id==='bannerbear'||id==='pdfshift') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return id==='bannerbear'?collectBannerbearPage(plugin.manifest,credentials,now,fetcher,receivedAt):
      collectPdfshiftPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id==='browserstack'||id==='saucelabs'||id==='pagerduty') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    if (id==='browserstack') return collectBrowserStackPage(plugin.manifest,credentials,now,fetcher,receivedAt)
    if (id==='saucelabs') return collectSauceLabsPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
    return collectPagerdutyPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id==='cloudconvert'||id==='convertapi'||id==='pdfco') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    if (id==='cloudconvert') return collectCloudConvertPage(plugin.manifest,credentials,now,fetcher,receivedAt)
    if (id==='convertapi') return collectConvertapiPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
    return collectPdfcoPage(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id==='dynadot') return collectDynadotPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt,cursor)
  if (id==='namesilo') return collectNameSiloPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt,cursor)
  if (id==='aimlapi') return collectAimlapiPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt,cursor)
  if (id==='mailtrap') return collectMailtrapPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt,cursor)
  if (id==='sendgrid') return collectSendGridPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt,cursor)
  if (id==='bulksms') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectBulkSmsPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id==='algolia') return collectAlgoliaPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id==='segment') return collectSegmentPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id==='sumologic') return collectSumologicPage(plugin.manifest,credentials,now,fetcher,cursor,receivedAt)
  if (id==='deepseek') return collectDeepseekPage(plugin.manifest,credentials,now,fetcher,cursor,receivedAt)
  if (id==='moonshot') return collectMoonshotPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id==='siliconflow') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectSiliconflowPage(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id === 'mailersend') return collectMailersendPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id === 'bunny') return collectBunnyPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id === 'gitlab') return collectGitlabPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id === 'hetzner' && !Object.hasOwn(credentials,'serverId')) return collectHetznerPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id === 'hostinger') return collectHostingerPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id === 'circleci') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectCircleCIPage(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id === 'civo') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectCivoSnapshot(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if(id==='gandi'){
    if(cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectGandi(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id==='mailgun') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectMailgun(plugin.manifest,credentials,now,fetcher)
  }
  if (id==='telnyx') return collectTelnyxPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id==='dataforseo') return collectDataForSeoPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id==='nanogpt') return collectNanogptPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id==='hanzo') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectHanzoPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id==='bird') return collectBirdPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id==='plivo') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectPlivoPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id === 'openai') return collectOpenAIPage(plugin.manifest,credentials,now,fetcher,cursor)
  if (id === 'anthropic') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectAnthropicSnapshot(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id === 'github') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectGitHubBilling(plugin.manifest,credentials,now,fetcher,'snapshot',receivedAt,verifiedGitHubOrganizationId)
  }
  if (id === 'twilio' && credentials.billingGroupId) {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectReports(plugin.manifest,credentials,[{adapter:twilioBillingGroupUsage,asOf:now,resourceId:'account',receivedAt}],fetcher)
  }
  if (id === 'linode') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectLinodeSnapshot(plugin.manifest,credentials,now,fetcher,receivedAt)
  }
  if (id === 'leaseweb') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectLeasewebInvoices(plugin.manifest,credentials,now,fetcher)
  }
  if (id === 'openrouter') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectOpenRouterReports(plugin.manifest,credentials,now,fetcher)
  }
  if (id === 'aws') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectAwsFreeTier(plugin.manifest,credentials,now,fetcher)
  }
  if (id === 'oci') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    // Oracle's cost data can take up to 48 hours to appear.
    const reportTime = new Date(Date.parse(now) - 2 * 86_400_000).toISOString()
    return collectOciUsage(plugin.manifest,credentials,now,reportTime,fetcher,'snapshot')
  }
  const billing = organizationBilling.get(id)
  if (billing) {
    if (cursor !== undefined && id !== 'posthog') throw new ProviderError('unsupported_cursor')
    return billing.collect(plugin.manifest,credentials,now,fetcher,undefined,receivedAt,cursor)
  }
  if (id === 'cloudinary') {
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    if (Object.hasOwn(credentials,'provisioningAccountId')) return collectCloudinaryAccount(plugin.manifest,credentials,now,fetcher)
    return collectReports(plugin.manifest,credentials,[{adapter:cloudinaryAdmin,asOf:now,resourceId:'environment/'+credentials.cloudName}],fetcher)
  }
  if (id === 'postmark') {
    if (Object.hasOwn(credentials,'accountToken')) return collectPostmarkAccountPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectPostmarkServerPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt)
  }
  if (id==='resend') return collectResendPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id==='brevo') return collectBrevoPage(plugin.manifest,credentials,now,fetcher,undefined,receivedAt,undefined,cursor)
  if (usesProjectInventory(id,credentials)) return collectProjectInventoryPage(id,plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  if (id === 'cloudflare') return collectCloudflarePage(plugin,credentials,now,cursor,fetcher,receivedAt,sourceRetryAt)
  if (id === 'neon') {
    if (!Object.hasOwn(credentials,'projectId')) return collectNeonAccountPage(plugin.manifest,credentials,now,fetcher,cursor)
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectNeonResourcePage(plugin.manifest,credentials,['project/' + credentials.projectId],now,{fetcher})
  }
  if (id === 'upstash' && !Object.hasOwn(credentials,'databaseId')) return collectUpstashAccountPage(plugin.manifest,credentials,now,fetcher,cursor)
  if (id === 'qdrant' && !Object.hasOwn(credentials,'clusterId')) return collectQdrantAccountPage(plugin.manifest,credentials,now,fetcher,cursor)
  if (id === 'supabase' && !Object.hasOwn(credentials,'projectId')) return collectSupabaseAccountPage(plugin.manifest,credentials,now,fetcher,cursor,receivedAt)
  if (id === 'turso' && !Object.hasOwn(credentials,'databaseId')) return collectTursoInventoryPage(plugin.manifest,credentials,now,fetcher,cursor,undefined,receivedAt)
  const manifest = id === 'upstash' ? upstashResourceManifest(plugin.manifest) :
    id === 'supabase' ? supabaseResourceManifest(plugin.manifest) : id === 'qdrant' ? qdrantResourceManifest(plugin.manifest) :
    id === 'turso' ? tursoResourceManifest(plugin.manifest) : plugin.manifest
  const adapter = providerAdapter(id)
  const supplemental = supplementalAdapters.get(id)?.filter(report => report.snapshot !== false && reportEnabled(report,credentials)) ?? []
  if (adapter && (supplemental.length || id === 'ionos_cloud') && cursor === undefined) {
    validateCredentials(manifest,credentials)
    const resourceId = adapter.resourceId?.(credentials) ?? resourceFor(id,credentials)
    const page = await collectReports(manifest,credentials,[adapter,...supplemental].map(adapter => ({
      adapter,asOf:now,resourceId,receivedAt:id === 'digitalocean' || id === 'elevenlabs' || id === 'supabase' || id === 'twilio' || id === 'vultr' ||
        (id === 'turso' && !adapter.history) || adapter === upcloudNetworkUsage ||
      id === 'mailjet' || ['aircloud-balance','aircloud-forecast','aircloud-inference-detail','aircloud-invoices','aircloud-transactions','aircloud-prices',
          'apify-account-limits','matmul-billing','northflank-credit-balance','venice-balance'].includes(adapter.source ?? '') ? receivedAt : undefined
    })),fetcher)
    if (id === 'turso') return applyTursoSubscription(page)
    if (id === 'supabase') return {...page,refreshResourceMetrics:supabaseProjectRefresh(resourceId,page.sources ?? [])}
    return page
  }
  const http = adapter
    ? createProviderHttp(manifest,adapter,credentials,fetcher,undefined,now)
    : {get:async () => { throw new ProviderError('invalid_manifest') }}
  if (!adapter) validateCredentials(manifest,credentials)
  const resourceId = adapter?.resourceId?.(credentials) ?? resourceFor(id,credentials)
  return plugin.collect({now,resourceId,http,billingCurrency:credentials.billingCurrency}, 'snapshot',cursor)
}

function historyAdapters(id: string) {
  const primary = providerAdapter(id)
  return [...(primary ? [primary] : []), ...(supplementalAdapters.get(id) ?? [])].filter(report => report.history)
}

export function providerHistoryCadence(id: string): 'day' | 'month' | undefined {
  if (['aimlapi','algolia','bird','bitly','brevo','bulksms','cloudflare','convertapi','dataforseo','dynadot','firecrawl','hanzo','hostinger','mailgun','mailtrap','moonshot','namesilo','nanogpt','pagerduty','pdfshift','plivo','postmark','resend','saucelabs','searchapi','segment','sendgrid','tavily','telnyx'].includes(id)) return 'day'
  if (id === 'gitlab') return 'month'
  const reports = historyAdapters(id)
  return reports.some(report => report.history === 'day') ? 'day' : reports.length ? 'month' : undefined
}

export function providerHistoryFloor(id: string, now: number) {
  if (id === 'searchapi') return searchApiHistoryFloor(now)
  if (id === 'firecrawl') return firecrawlHistoryFloor(now)
  if (id === 'convertapi') return convertapiHistoryFloor(now)
  if (id === 'algolia') return algoliaHistoryFloor(now)
  if (id === 'moonshot') return moonshotHistoryFloor(now)
  if (id === 'dataforseo') return dataForSeoHistoryFloor(now)
  if (id === 'mailgun') return mailgunHistoryFloor(now)
  if (id === 'mailjet') {
    const current = new Date(now)
    const target = new Date(now)
    target.setUTCMonth(current.getUTCMonth()-13,1)
    const last = new Date(Date.UTC(target.getUTCFullYear(),target.getUTCMonth()+1,0)).getUTCDate()
    target.setUTCDate(Math.min(current.getUTCDate(),last))
    return new Date(Math.ceil(target.getTime()/86_400_000)*86_400_000).toISOString().slice(0,10)
  }
  if (id === 'mailersend') return new Date((Math.ceil(now/86_400_000)-183)*86_400_000).toISOString().slice(0,10)
  if (id === 'cloudinary') return cloudinaryHistoryFloor(now)
  if (id === 'neon') return neonHistoryFloor(now)
  if (id === 'github') return githubHistoryFloor(now)
  if (id === 'upcloud') return upcloudHistoryFloor
  if (id === 'bunny') {
    const floor = new Date(now)
    floor.setUTCFullYear(floor.getUTCFullYear() - 1)
    return floor.toISOString().slice(0,10)
  }
  if (id === 'hetzner') {
    const day = 86_400_000
    return new Date(Math.ceil((now - 30 * day) / day) * day).toISOString().slice(0,10)
  }
  if (id === 'railway') {
    const day = 86_400_000
    return new Date(Math.ceil((now - 90 * day) / day) * day).toISOString().slice(0,10)
  }
  if (id === 'anthropic') {
    const day = 86_400_000
    const earliest = Math.max(Date.UTC(2026,0,1),Math.ceil((now - 365 * day) / day) * day)
    return new Date(earliest).toISOString().slice(0,10)
  }
  const documentedRetention: Record<string,number> = {
    cloudflare:90, openrouter:30, upstash:upstashHistoryDays
  }
  const days = documentedRetention[id]
  return days ? new Date(now - days * 86_400_000).toISOString().slice(0,10) : undefined
}

export async function collectProviderHistory(
  id: string, credentials: Record<string,string>, date: string, observedAt: string, fetcher: typeof fetch = fetch, cursor?:string,
  receivedAt?: () => string, verifiedGitHubOrganizationId?: string
): Promise<CollectionPage> {
  const declared = findProvider(id)
  if (!declared) throw new ProviderError('unknown_provider')
  if (id === 'mistral' && credentials.mistralScope === 'standard') throw new ProviderError('unsupported_cursor')
  const start = instant(date + 'T00:00:00Z',true)
  const end = new Date(Date.parse(start) + 86_400_000).toISOString()
  const now = instant(observedAt,true)
  const reportingDayEnd = id === 'vercel' ? pacificDay(date).periodEnd : end
  if ((id==='moonshot'?moonshotReportingDay(date).readyAt:reportingDayEnd)>now ||
      (id==='sendgrid'&&date>sendGridLatestDate(Date.parse(now))) ||
      (id==='mailtrap'&&date>mailtrapReportingDate(now)) || (id==='namesilo'&&date>nameSiloReportingDate(now)) ||
      (id==='dynadot'&&date>dynadotReportingDate(now)) || (id==='convertapi'&&date>convertapiReportingDate(now)) ||
      (id==='pagerduty'&&date>pagerdutyLatestDate(Date.parse(now))) ||
      (id==='tavily'&&date>tavilyLatestDate(Date.parse(now)))) throw new ProviderError('invalid_timestamp')
  if (id === 'cloudinary' && Object.hasOwn(credentials,'provisioningAccountId')) throw new ProviderError('unsupported_cursor')
  const oldest = providerHistoryFloor(id,Date.parse(now))
  if (oldest && date < oldest) return {observations:[]}
  if (id === 'openai') return collectOpenAIPage(declared,credentials,now,fetcher,cursor,date)
  if (id==='searchapi'||id==='firecrawl') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    const latest = (id==='searchapi' ? searchApiLatestDate : firecrawlLatestDate)(Date.parse(now))
    if (date>latest) throw new ProviderError('invalid_timestamp')
    return (id==='searchapi' ? collectSearchApiPage : collectFirecrawlPage)(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id==='tavily') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectTavilyPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id==='bitly') return collectBitlyPage(declared,credentials,now,fetcher,date,receivedAt,cursor)
  if (id==='pdfshift') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectPdfshiftPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id==='saucelabs'||id==='pagerduty') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return id==='saucelabs'?collectSauceLabsPage(declared,credentials,now,fetcher,date,receivedAt):
      collectPagerdutyPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id==='convertapi') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectConvertapiPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id==='dynadot') return collectDynadotPage(declared,credentials,now,fetcher,date,receivedAt,cursor)
  if (id==='namesilo') return collectNameSiloPage(declared,credentials,now,fetcher,date,receivedAt,cursor)
  if (id==='aimlapi') return collectAimlapiPage(declared,credentials,now,fetcher,date,receivedAt,cursor)
  if (id==='mailtrap') return collectMailtrapPage(declared,credentials,now,fetcher,date,receivedAt,cursor)
  if (id==='sendgrid') return collectSendGridPage(declared,credentials,now,fetcher,date,receivedAt,cursor)
  if (id==='bulksms') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectBulkSmsPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id==='algolia') return collectAlgoliaPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id==='segment') return collectSegmentPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id==='moonshot') return collectMoonshotPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id === 'mailgun') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectMailgun(declared,credentials,now,fetcher,date)
  }
  if (id==='telnyx') return collectTelnyxPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id==='dataforseo') return collectDataForSeoPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id==='nanogpt') return collectNanogptPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id==='hanzo') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectHanzoPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id==='bird') return collectBirdPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id==='plivo') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectPlivoPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id === 'mailersend') return collectMailersendPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id === 'bunny') return collectBunnyPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id === 'hetzner' && !Object.hasOwn(credentials,'serverId')) return collectHetznerPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id === 'hostinger') return collectHostingerPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id === 'gitlab') {
    if (end.slice(8,10) !== '01') return {observations:[]}
    return collectGitlabPage(declared,credentials,now,fetcher,cursor,date.slice(0,7)+'-01',receivedAt)
  }
  if (id === 'postmark') {
    if (Object.hasOwn(credentials,'accountToken')) return collectPostmarkAccountPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectPostmarkServerPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id==='resend') return collectResendPage(declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id==='brevo') {
    if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
    return collectBrevoPage(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (usesProjectInventory(id,credentials)) return collectProjectInventoryPage(id,declared,credentials,now,fetcher,cursor,date,receivedAt)
  if (id === 'neon') {
    if (!Object.hasOwn(credentials,'projectId')) return collectNeonAccountPage(declared,credentials,now,fetcher,cursor,date)
    if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
    return collectNeonResourcePage(declared,credentials,['project/' + credentials.projectId],now,{date,fetcher})
  }
  if (id === 'upstash' && !Object.hasOwn(credentials,'databaseId')) return collectUpstashAccountPage(declared,credentials,now,fetcher,cursor,date)
  if (id === 'turso' && !Object.hasOwn(credentials,'databaseId')) return collectTursoInventoryPage(declared,credentials,now,fetcher,cursor,date)
  if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
  if (id === 'vercel') return collectVercelBilling(declared,credentials,reportingDayEnd,fetcher,now,receivedAt)
  if (id === 'anthropic') return collectAnthropicHistory(declared,credentials,end,now,fetcher,receivedAt)
  if (id === 'github') {
    const result = await collectGitHubBilling(declared,credentials,end,fetcher,'usage',receivedAt ?? (() => now),verifiedGitHubOrganizationId)
    const receipt = result.completedDailyCostWindow?.accountReceipt
    const organization = receipt?.billingAccountId.startsWith('organization-id/') ? receipt.billingAccountId : undefined
    return {...result,observations:result.observations.map(point => {
      const accountCost = point.metricId === 'github.daily_metered_cost' && point.resourceId === receipt?.billingAccountId
      const organizationSku = organization && point.resourceId.startsWith(organization + '/')
      return accountCost || organizationSku ? point : {...point,observedAt:now}
    })}
  }
  if (id === 'oci') return collectOciUsage(declared,credentials,now,end,fetcher,'history')
  if (id === 'leaseweb') {
    if (end.slice(8,10) !== '01') return {observations:[]}
    return collectLeasewebInvoices(declared,credentials,end,fetcher,now)
  }
  const billing = organizationBilling.get(id)
  if (billing) {
    const cadence = billing.adapter.history
    if (!cadence || (cadence === 'month' && end.slice(8,10) !== '01')) return {observations:[]}
    return billing.collect(declared,credentials,now,fetcher,date,receivedAt)
  }
  if (id === 'qdrant' && !Object.hasOwn(credentials,'clusterId')) return collectQdrantAccountReports(declared,credentials,now,{date,fetcher})
  const manifest = id === 'qdrant' ? qdrantResourceManifest(declared) :
    id === 'upstash' ? upstashResourceManifest(declared) :
    id === 'turso' ? tursoResourceManifest(declared) : declared
  const isMonthEnd = end.slice(8,10) === '01'
  const resourceId = adapters.get(id)?.resourceId?.(credentials) ?? resourceFor(id,credentials)
  const reports = id === 'cloudflare' ? [] : historyAdapters(id).flatMap((adapter): CollectionReport[] => {
      if (adapter.history === 'month' && !isMonthEnd || !reportEnabled(adapter,credentials)) return []
      // These two reports have different documented history floors.
      if ((adapter.source === 'novita-invoice' && date < '2025-10-01') ||
          (adapter.source === 'novita-key' && date < '2026-01-01')) return []
      const asOf = adapter.window === 'current_utc_billing_month' ? start :
        adapter.window === 'previous_est_day_dates' ? new Date(Date.parse(end) + 21_600_000).toISOString() : reportingDayEnd
      if (asOf > now) return []
      return [{adapter,asOf,resourceId,collectedAt:['wasabi','fal','twilio','mailjet'].includes(id) ? now : undefined}]
    })
  if (id !== 'cloudflare' && !reports.length) return {observations:[]}
  if (id === 'atlas_cloud') reports.push({adapter:atlasBalance,asOf:now,resourceId,identityOnly:true})
  if (id === 'brightdata') reports.push({adapter:brightdataStatus,asOf:now,resourceId,identityOnly:true})
  const result = id === 'cloudflare' ? await collectCloudflareHistorical(manifest,credentials,end,fetcher)
    : id === 'openrouter' ? await collectOpenRouterReports(manifest,credentials,now,fetcher,end)
      : await collectReports(manifest,credentials,reports,fetcher,'history')
  return {
    ...result,
    ...(result.withdrawnCosts ? {withdrawnCosts:result.withdrawnCosts.map(cost => ({...cost,observedAt:now}))} : {}),
    observations:result.observations.filter(point => point.reportedDate === date || (
      point.periodStart && point.periodEnd && point.periodStart < point.periodEnd && point.periodEnd <= now &&
      point.periodEnd > start && point.periodStart < end
    ) || (id === 'fal' && isMonthEnd && point.metricId === 'fal.focus_invoice_billed_cost' &&
      point.periodStart?.slice(0,7) === date.slice(0,7) && point.periodEnd && point.periodEnd <= now
    ) || (id === 'novita' && isMonthEnd && point.reportedDate === date.slice(0,7) + '-01' &&
      point.periodEnd && point.periodEnd <= now)).map(point => ({...point,observedAt:now}))
  }
}

/** Collect observations for a snapshot within a bounded number of requests. */
export async function collectProvider(id: string, credentials: Record<string,string>, asOf: string, fetcher: typeof fetch = fetch): Promise<readonly ProviderObservation[]> {
  if (id === 'upstash' && !Object.hasOwn(credentials,'databaseId')) {
    const manifest = findProvider(id)!
    const {resources,report} = await readUpstashSnapshotSources(manifest,credentials,asOf,fetcher,true)
    const points: ProviderObservation[] = [...report.observations]
    let error = report.error
    for (let index = 0; index < resources.length; index += upstashPageSize) {
      const ids = resources.slice(index,index + upstashPageSize).map(resource => resource.id)
      const page = await collectUpstashAccountResourcePage(manifest,credentials,ids,asOf,{fetcher})
      error ??= page.error
      points.push(...page.observations)
    }
    if (!points.length && error) throw new ProviderError(error,report.retryAt)
    return points
  }
  if (id === 'openai') {
    const points:ProviderObservation[] = []
    let cursor:string|undefined
    do {
      const page = await collectProviderPage(id,credentials,asOf,cursor,fetcher)
      points.push(...page.observations)
      if (page.error) {
        if (!points.length) throw new ProviderError(page.error,page.retryAt,undefined,page.sources)
        break
      }
      if (page.nextCursor && page.nextCursor === cursor) throw new ProviderError('upstream_error')
      cursor = page.nextCursor
    } while (cursor)
    return points
  }
  const neonAccount = id === 'neon' && !Object.hasOwn(credentials,'projectId')
  const qdrantAccount = id === 'qdrant' && !Object.hasOwn(credentials,'clusterId')
  if (neonAccount || qdrantAccount || ['aimlapi','bitly','brevo','bunny','dataforseo','dynadot','firecrawl','getblock','gitlab','hetzner','hostinger','mailersend','mailtrap','namesilo','scraperapi','scrapingant','scrapingbee','searchapi','sendgrid','serpapi','serpex','telnyx'].includes(id) ||
      (id === 'supabase' && !Object.hasOwn(credentials,'projectId')) ||
      (id === 'turso' && !Object.hasOwn(credentials,'databaseId')) ||
      (id === 'postmark' && Object.hasOwn(credentials,'accountToken')) || usesProjectInventory(id,credentials)) {
    const points: ProviderObservation[] = []
    const seenResources = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    let failure: CollectionPage['error']
    do {
      const page = await collectProviderPage(id,credentials,asOf,cursor,fetcher)
      for (const resource of page.resources ?? []) {
        if (seenResources.has(resource.id)) throw new ProviderError('invalid_response')
        seenResources.add(resource.id)
      }
      failure ??= page.error
      points.push(...page.observations)
      cursor = page.nextCursor
      if (cursor && seenCursors.has(cursor)) throw new ProviderError('invalid_response')
      if (cursor) seenCursors.add(cursor)
    } while (cursor)
    if (!points.length && failure) throw new ProviderError(failure)
    return points
  }
  if (id !== 'cloudflare') {
    const page = await collectProviderPage(id,credentials,asOf,undefined,fetcher)
    if (id === 'posthog' && page.nextCursor) {
      const next = await collectProviderPage(id,credentials,asOf,page.nextCursor,fetcher)
      return [...page.observations,...next.observations]
    }
    if (id === 'vercel' && !page.observations.length && page.error) throw new ProviderError(page.error,page.retryAt,undefined,page.sources)
    if (['aws','bulksms','circleci','civo','cloudconvert','convertapi','hanzo','mailgun','nanogpt','neon'].includes(id) && !page.observations.length && page.error) throw new ProviderError(page.error,page.retryAt)
    return page.observations
  }

  const points: ProviderObservation[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let request = 0; request < 10; request++) {
    const page = await collectProviderPage(id,credentials,asOf,cursor,fetcher)
    for (const resource of page.resources ?? []) {
      if (seen.has(resource.id)) throw new ProviderError('invalid_response')
      seen.add(resource.id)
    }
    points.push(...page.observations)
    cursor = page.nextCursor
    if (cursor === undefined) return points
  }
  throw new ProviderError('upstream_error')
}

/** One cancellable collection partition. Historical partitions use a closed source reporting date. */
export async function syncProviderPage(id: string, credentials: Record<string,string>, request: ProviderSyncRequest,
  fetcher: typeof fetch = fetch): Promise<CollectionPage> {
  const signal = request.signal
  signal?.throwIfAborted()
  const read: typeof fetch = signal ? (input,init) => fetcher(input,{
    ...init,signal:init?.signal ? AbortSignal.any([signal,init.signal]) : signal
  }) : fetcher
  try {
    // Application sync upgrades legacy Neon credentials to use their full organization.
    const scope = id === 'neon' ? neonAccountCredentials(findProvider(id)!,credentials) : credentials
    if (request.kind === 'snapshot') return await collectProviderPage(id,scope,request.observedAt,request.cursor,read,request.receivedAt,
      undefined,request.sourceRetryAt)
    if (request.kind === 'history') return await collectProviderHistory(id,scope,request.date,request.observedAt,read,request.cursor,request.receivedAt)
    throw new ProviderError('invalid_response')
  } finally {
    // A partial source response or a transport timeout can coincide with a caller cancellation.
    signal?.throwIfAborted()
  }
}
