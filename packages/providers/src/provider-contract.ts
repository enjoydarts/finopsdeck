import {betterstackDefinition} from '../betterstack/definition.ts'
import {capabilityKeys,validateMetricDefinition,type CapabilityKey,type CapabilityReport,type CapabilityState,
  type MetricDefinition,type ProviderContract,type VerificationLevel} from '../../plugin-sdk/src/metric-definitions.ts'
import type {CollectionPage,Manifest} from '../../plugin-sdk/src/types.ts'
import {findProvider,isPrimaryMetric} from './catalog.ts'
import {providerAccessRequirements} from './provider-access.ts'
import {utcDailyReportedCostSources,utcDailyVariableCostMetrics} from './forecast-sources.ts'
import {moonshotDailyCharge} from './cost-mapping.ts'
import {neonConsumptionFields} from './platform-metrics.ts'
import {supplementalAdapters} from './supplemental-adapters.ts'
import {isCostObservation} from './observations.ts'
import {expansionById} from '../expansion/definitions.ts'
import {leasewebInvoiceSource} from '../leaseweb/adapter.ts'
import {mailgunSources} from '../mailgun/adapter.ts'
import {telnyxSources,telnyxSpec} from '../telnyx/definition.ts'
import {dataForSeoNames} from '../dataforseo/definition.ts'
import {brevoSources} from '../brevo/definition.ts'
import {postmarkMetadata} from '../postmark/definition.ts'
import {resendDefinition} from '../resend/definition.ts'
import {moonshotDefinition} from '../moonshot/definition.ts'
import {algoliaDefinition} from '../algolia/definition.ts'
import {sources as aimlapiSources} from '../aimlapi/definition.ts'
import {sendGridDefinition} from '../sendgrid/definition.ts'
import {githubPersonalCreditsSource,githubPersonalSummarySource} from '../github/billing.ts'
import {cloudConvertSources} from '../cloudconvert/definition.ts'
import {computeSources} from '../compute_network/definition.ts'
import {source as getblockSource} from '../getblock/definition.ts'
import {bitlySources} from '../bitly/definition.ts'
import {inventories as bannerbearInventories,inventorySource as bannerbearInventorySource} from '../bannerbear/definition.ts'
import {quotaSources,sumoSources} from '../sumologic/definition.ts'
import {upstashProducts} from './upstash-products.ts'
import {qstashInventoryDocs,qstashStatsDocs} from './upstash-qstash.ts'
import {upstashIndexProducts} from './upstash-index-resources.ts'

const billingDocs = 'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/'
const analyticsDocs = 'https://developers.cloudflare.com/analytics/graphql-api/'
const inventoryDocs = 'https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/list/'
const r2StorageDocs = 'https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/metrics/methods/list/'
const r2BandwidthDocs = 'https://developers.cloudflare.com/r2/platform/metrics-analytics/#bandwidth-dataset'
const activityDocs = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint'
const databaseDocs = 'https://upstash.com/docs/devops/developer-api/redis/get_database'
const scalewayConsumptionDocs = 'https://www.scaleway.com/en/developers/api/billing/consumption'
const scalewayInvoiceDocs = 'https://www.scaleway.com/en/developers/api/billing/invoices'
const forecastMetrics = new Set<string>([...utcDailyVariableCostMetrics,
  ...Object.values(utcDailyReportedCostSources).map(source=>source.metricId),moonshotDailyCharge])
const neonDailyMetrics = new Set<string>(neonConsumptionFields.map(([,key]) => key))
const organizationBillingProviders = new Set(['aiven','mongodb_atlas','posthog','clickhouse_cloud','elastic_cloud','datadog'])
// Grain and scope of each primary adapter that reads a historical partition.
// The registry test checks these declarations against executable history routes.
const primaryHistory: Readonly<Record<string,readonly ['daily'|'monthly',MetricDefinition['scope']]>> = {
  vercel:['daily','account'], sentry:['daily','unknown'], openai:['daily','account'], anthropic:['daily','account'],
  github:['daily','account'], neon:['daily','project'], turso:['daily','resource'], postmark:['daily','unknown'],
  bunny:['daily','account'], scaleway:['monthly','account'], grafana:['monthly','account'],
  betterstack:['daily','account']
}
const priceMetrics = new Set(['serpapi.plan_price','compute_network.model_input_price_per_million_tokens',
  'compute_network.model_output_price_per_million_tokens','getblock.plan_base_quote','getblock.plan_first_quote','getblock.plan_renewal_quote',
  'pdfshift.catalog_period_price','apify.plan_base_price','apify.plan_usage_discount','apify.daily_service_unit_price','apify.cycle_service_unit_price',
  'apify.daily_tier_unit_price','apify.cycle_tier_unit_price','betterstack.plan_price','betterstack.price_quantity',
  'hyperstack.active_resource_rate','mistral.monthly_metric_unit_price','brightdata.plan_unit_price','brightdata.plan_monthly_commitment',
  'aircloud.realtime_input_price','aircloud.realtime_output_price','aircloud.realtime_cached_input_price',
  'matmul_cloud.instance_hourly_rate','matmul_cloud.offer_hourly_rate','fal.model_unit_price','fal.serverless_unit_price',
  'bunny.pull_zone_price_per_byte','bunny.pull_zone_optimizer_monthly_price','bunny.optimizer_monthly_price_per_zone',
  'bunny.drm_monthly_price_per_library','bunny.drm_price_per_license',
  ...['hourly','monthly','gb_month','tb_traffic'].flatMap(item=>['net','gross'].map(tax=>'hetzner.list_'+item+'_'+tax)),
  'hetzner.backup_price_percent','hetzner.vat_rate','hostinger.catalog_period_price','hostinger.catalog_first_period_price','hostinger.gpu_hourly_rate',
  'dataforseo.base_price_per_request','dataforseo.base_price_per_result'])
const runpodResourceBilling = ['runpod-daily-pods','runpod-daily-serverless','runpod-daily-network-volumes','runpod-daily-clusters']
const hyperstackResources = ['hyperstack-active-billing-usage','hyperstack-inactive-billing-usage']
const sentryStatsSources = ['sentry-attachment-bytes','sentry-attachment-count','sentry-event-count','sentry-profile-duration','sentry-profile-duration-ui']
const gitlabUsageSources = ['gitlab-monthly-compute','gitlab-project-compute','gitlab-subscription-credits','gitlab-subscription-credit-days']
const mailjetStatsSources = ['mailjet-key-lifetime','mailjet-key-event-day','mailjet-key-message-day']
const mailjetCampaignSources = ['mailjet-sent-campaigns-count','mailjet-sent-campaign-activity']
const birdDailySources=[
  ...['sms','call','leg','conversation','email','flow','invocation','step'].map(item=>'bird-legacy-'+item),
  ...['sms-out','sms-in','whatsapp-out','whatsapp-in','amb-out','amb-in','amb-conversations','email-out'].map(item=>'bird-workspace-'+item)
]
const plivoUsageSources=['plivo-day-traffic','plivo-day-other-charges','plivo-day-subaccounts']
const segmentWorkspace=['segment-workspace-api-calls','segment-workspace-mtu','segment-workspace-event-volume']
const segmentResources=['segment-source-api-calls','segment-source-mtu','segment-source-event-volume']
const algoliaUsageSources=['algolia-application-usage','algolia-operation-and-capacity']
const sumoQuotas=[sumoSources.status,sumoSources.children,sumoSources.monitors,sumoSources.slos,sumoSources.ingest,...quotaSources.map(([, ,source])=>source)]
const browserStackUsage=['browserstack-automate-plan','browserstack-app-plan','browserstack-app-pool','browserstack-js-status']
const sauceHistory=['saucelabs-vdc-usage','saucelabs-rdc-usage','saucelabs-org-activity']
const pagerDutyHistory=['pagerduty-advance-usage','pagerduty-incident-usage']
const operationsProviders=['browserstack','saucelabs','pagerduty']
const workspaceProviders=['bannerbear','bitly','pdfshift']
const bitlyHistory=[bitlySources.orgDay,bitlySources.history,bitlySources.links,bitlySources.engagements,bitlySources.clicks,bitlySources.scans]
const bannerbearCredits=['bannerbear-v5-account','bannerbear-v5-ai-quota','bannerbear-v2-account']
const bannerbearResources=[...bannerbearInventories.map(bannerbearInventorySource),'bannerbear-v2-projects','bannerbear-v2-current-project']
const scrapingProviders=['scraperapi','scrapingant','scrapingbee']
const searchProviders=['firecrawl','searchapi','serpapi','serpex']
const accountProviders=['compute_network','getblock','tavily',...scrapingProviders,...searchProviders]
const getblockResources=['tokens','dedicated','limitless','subscriptions','webhooks','address_lists'].map(getblockSource)
const billingSources: Readonly<Record<string,Partial<Record<CapabilityKey,readonly string[]>>>> = {
  aimlapi:{billing:[aimlapiSources.cost],balance:[aimlapiSources.wallet,aimlapiSources.legacy],
    usage:[aimlapiSources.cost,aimlapiSources.usage,aimlapiSources.managed,aimlapiSources.models,aimlapiSources.managedModels],
    historicalUsage:[aimlapiSources.cost,aimlapiSources.movements,aimlapiSources.usage,aimlapiSources.managed,aimlapiSources.models,aimlapiSources.managedModels],
    quotas:[aimlapiSources.keys],resources:[aimlapiSources.keys,aimlapiSources.usage,aimlapiSources.managed]},
  aircloud:{billing:['aircloud-usage','aircloud-invoices'],balance:['aircloud-balance'],
    usage:['aircloud-usage','aircloud-inference-detail','aircloud-chargeback'],historicalUsage:['aircloud-usage','aircloud-chargeback'],
    resources:['aircloud-invoices','aircloud-transactions','aircloud-inference-detail','aircloud-chargeback'],pricing:['aircloud-prices']},
  algolia:{usage:[...algoliaUsageSources,'algolia-index-inventory'],historicalUsage:algoliaUsageSources,
    resources:[...algoliaUsageSources,'algolia-index-inventory']},
  apify:{billing:['apify-monthly-usage'],usage:['apify-account-limits','apify-monthly-usage'],quotas:['apify-account-limits'],
    historicalUsage:['apify-monthly-usage'],pricing:['apify-account-plan','apify-monthly-usage']},
  atlas_cloud:{billing:['atlas-account-costs','atlas-model-key-costs'],usage:['atlas-account-usage','atlas-model-key-usage'],
    historicalUsage:['atlas-account-costs','atlas-account-usage','atlas-model-key-costs','atlas-model-key-usage'],
    balance:['atlas-balance'],resources:['atlas-model-key-costs','atlas-model-key-usage']},
  bird:{balance:['bird-legacy-balance','bird-wallets'],usage:birdDailySources,historicalUsage:birdDailySources,
    quotas:['bird-workspace-quotas','bird-workspace-rates']},
  bannerbear:{usage:[...bannerbearCredits,...bannerbearResources],quotas:[...bannerbearCredits,'bannerbear-v5-instant-urls'],
    balance:bannerbearCredits,resources:bannerbearResources},
  bitly:{usage:[bitlySources.plan,bitlySources.platform,bitlySources.current,...bitlyHistory],quotas:[bitlySources.plan,bitlySources.platform],
    resources:[bitlySources.orgs,bitlySources.groups],historicalUsage:bitlyHistory},
  pdfshift:{usage:['pdfshift-credits','pdfshift-logs','pdfshift-templates'],quotas:['pdfshift-account','pdfshift-credits'],
    balance:['pdfshift-credits'],resources:['pdfshift-invoices','pdfshift-pricing'],
    historicalUsage:['pdfshift-logs'],pricing:['pdfshift-pricing']},
  browserstack:{usage:browserStackUsage,quotas:[...browserStackUsage,'browserstack-team-allocation'],
    resources:['browserstack-app-pool','browserstack-team-allocation']},
  saucelabs:{usage:['saucelabs-live-concurrency',...sauceHistory],quotas:['saucelabs-live-concurrency',...sauceHistory.slice(0,2)],
    historicalUsage:sauceHistory,resources:['saucelabs-live-concurrency',...sauceHistory]},
  pagerduty:{usage:['pagerduty-licenses',...pagerDutyHistory],quotas:['pagerduty-licenses'],
    resources:['pagerduty-licenses','pagerduty-advance-usage'],historicalUsage:pagerDutyHistory},
  bulksms:{balance:['bulksms-profile'],quotas:['bulksms-profile'],
    usage:['bulksms-message-counts','bulksms-message-parts','bulksms-message-credits'],
    historicalUsage:['bulksms-message-counts','bulksms-message-parts','bulksms-message-credits']},
  brevo:{balance:[brevoSources.plans],quotas:[brevoSources.verticals,brevoSources.master,brevoSources.child],
    usage:[brevoSources.today,brevoSources.email,brevoSources.sms],historicalUsage:[brevoSources.email,brevoSources.sms],
    resources:[brevoSources.inventory,brevoSources.child]},
  aiven:{billing:['invoices','marketplace'],historicalUsage:['invoices','marketplace'],resources:['invoice_lines','marketplace']},
  betterstack:{billing:['betterstack-usage-overview'],usage:['betterstack-log-volume','betterstack-usage-details'],
    historicalUsage:['betterstack-usage-overview','betterstack-log-volume','betterstack-usage-details'],pricing:['betterstack-pricing'],
    quotas:['betterstack-pricing'],resources:['betterstack-log-volume','betterstack-usage-details']},
  brightdata:{billing:['brightdata-cost-products'],balance:['brightdata-balance','brightdata-free-tier'],
    usage:['brightdata-free-tier'],quotas:['brightdata-free-tier'],pricing:['brightdata-pricing'],
    historicalUsage:['brightdata-cost-products'],resources:['brightdata-cost-products','brightdata-cost-zones','brightdata-cost-datasets']},
  bunny:{billing:['bunny-billing','bunny-billing-records','bunny-zone-summary','bunny-payment-requests'],balance:['bunny-billing'],
    usage:['bunny-daily-statistics','bunny-billing-components'],resources:['bunny-pull-zones'],historicalUsage:['bunny-daily-statistics']},
  circleci:{usage:['circleci-org-insights','circleci-project-insights'],resources:['circleci-project-insights']},
  cloudconvert:{balance:[cloudConvertSources.user],
    usage:[cloudConvertSources.jobs,cloudConvertSources.tasks,cloudConvertSources.credits,cloudConvertSources.duration],
    resources:[cloudConvertSources.tasks]},
  compute_network:{balance:[computeSources.balance],usage:[computeSources.balance],pricing:[computeSources.models],resources:[computeSources.models]},
  getblock:{balance:['getblock-prepaid','getblock-cu'],usage:['getblock-limits','getblock-stats'],
    quotas:['getblock-plan','getblock-limits'],pricing:['getblock-pricing'],resources:getblockResources},
  firecrawl:{balance:['firecrawl-credits','firecrawl-tokens'],usage:['firecrawl-concurrency','firecrawl-queue','firecrawl-activity',
    'firecrawl-monthly-credits','firecrawl-monthly-tokens','firecrawl-daily-credits','firecrawl-daily-endpoints'],
    quotas:['firecrawl-credits','firecrawl-tokens','firecrawl-concurrency','firecrawl-queue'],
    resources:['firecrawl-daily-endpoints','firecrawl-activity'],
    historicalUsage:['firecrawl-monthly-credits','firecrawl-monthly-tokens','firecrawl-daily-credits','firecrawl-daily-endpoints']},
  searchapi:{balance:['searchapi-account'],usage:['searchapi-account','searchapi-hourly','searchapi-analytics'],
    quotas:['searchapi-account','searchapi-hourly'],resources:['searchapi-analytics-engines'],
    historicalUsage:['searchapi-analytics','searchapi-analytics-engines']},
  serpex:{balance:['serpex-credits'],quotas:['serpex-rate-limit'],
    usage:['serpex-usage-1d','serpex-usage-7d','serpex-usage-30d','serpex-products-1d','serpex-products-7d','serpex-products-30d','serpex-recent-sample'],
    resources:['serpex-products-1d','serpex-products-7d','serpex-products-30d','serpex-recent-sample']},
  serpapi:{balance:['serpapi-extra-credits'],usage:['serpapi-monthly-searches','serpapi-hourly-throughput'],
    quotas:['serpapi-monthly-searches','serpapi-hourly-throughput'],pricing:['serpapi-plan'],resources:['serpapi-plan','serpapi-renewal']},
  scraperapi:{balance:['scraperapi-account'],usage:['scraperapi-account','scraperapi-jobs'],
    quotas:['scraperapi-account'],resources:['scraperapi-parsers','scraperapi-projects','scraperapi-jobs']},
  scrapingant:{balance:['scrapingant-subscription'],usage:['scrapingant-subscription'],
    quotas:['scrapingant-subscription'],resources:['scrapingant-subscription']},
  scrapingbee:{balance:['scrapingbee-credit-usage'],usage:['scrapingbee-credit-usage','scrapingbee-concurrency'],
    quotas:['scrapingbee-credit-usage','scrapingbee-concurrency'],resources:['scrapingbee-renewal']},
  tavily:{billing:['tavily-org'],usage:['tavily-account-usage','tavily-key-usage','tavily-logs','tavily-org'],
    historicalUsage:['tavily-logs','tavily-org'],quotas:['tavily-account-usage','tavily-key-usage'],resources:['tavily-key-usage','tavily-org-breakdown']},
  convertapi:{usage:['convertapi-account','convertapi-statistics','convertapi-statistics-formats'],
    quotas:['convertapi-account'],resources:['convertapi-statistics-formats'],
    historicalUsage:['convertapi-statistics','convertapi-statistics-formats']},
  pdfco:{balance:['account-balance']},
  civo:{usage:['civo-account-quota','civo-daily-charges','civo-month-to-date-charges'],quotas:['civo-account-quota'],
    resources:['civo-regions','civo-sizes','civo-daily-charges'],historicalUsage:['civo-daily-charges']},
  clickhouse_cloud:{billing:['usage_cost','inference_usage_cost'],usage:['usage_cost','inference_usage_cost'],
    historicalUsage:['usage_cost','inference_usage_cost'],balance:['credit_balances'],resources:['usage_cost','inference_usage_cost','credit_balances']},
  digitalocean:{billing:['/v2/customers/my/balance','/v2/customers/my/invoices'],
    balance:['/v2/customers/my/balance','/v2/customers/my/prepayment_config'],quotas:['/v2/customers/my/prepayment_config'],
    historicalUsage:['/v2/customers/my/invoices','/v2/customers/my/billing_history']},
  dnsimple:{billing:['dnsimple-billing-charges'],usage:['dnsimple-dns-analytics','dnsimple-zone-analytics'],
    resources:['dnsimple-domains','dnsimple-zones','dnsimple-zone-analytics'],
    historicalUsage:['dnsimple-billing-charges','dnsimple-dns-analytics','dnsimple-zone-analytics']},
  elevenlabs:{billing:['elevenlabs-invoices','elevenlabs-workspace-cost','elevenlabs-product-cost'],
    usage:['elevenlabs-subscription','elevenlabs-workspace-credits','elevenlabs-product-cost'],
    quotas:['elevenlabs-subscription'],resources:['elevenlabs-workspace-cost','elevenlabs-product-cost','elevenlabs-workspace-credits'],
    historicalUsage:['elevenlabs-workspace-cost','elevenlabs-product-cost','elevenlabs-workspace-credits']},
  gandi:{balance:['gandi-billing-info'],usage:['gandi-domain-inventory'],resources:['gandi-domain-inventory']},
  dynadot:{balance:['dynadot-balance'],usage:['dynadot-domains','dynadot-orders','dynadot-order-amounts'],
    resources:['dynadot-domains','dynadot-orders'],historicalUsage:['dynadot-orders','dynadot-order-amounts'],
    quotas:['dynadot-tier']},
  elastic_cloud:{billing:['invoices','consumption','billing_access'],usage:['consumption','instances','billing_access'],
    historicalUsage:['consumption','billing_access'],balance:['prepaid_credits','billing_access'],resources:['invoices','instances','billing_access']},
  datadog:{billing:['historical_cost','historical_org_cost','historical_product_cost','estimated_cost','projected_cost']},
  dataforseo:{balance:[dataForSeoNames.funds],usage:[dataForSeoNames.requests,dataForSeoNames.spend,dataForSeoNames.tasks],
    resources:[dataForSeoNames.tasks],quotas:[dataForSeoNames.spend,dataForSeoNames.requests],
    historicalUsage:[dataForSeoNames.tasks],pricing:[dataForSeoNames.prices]},
  deepseek:{balance:['deepseek-user-balance'],usage:['deepseek-files'],resources:['deepseek-models','deepseek-files']},
  fastly:{billing:['/billing/v3/invoices'],historicalUsage:['/billing/v3/invoices']},
  fal:{billing:['fal-focus-invoice','fal-model-events'],nativeFocus:['fal-focus-invoice','fal-focus-estimate'],
    usage:['fal-model-usage','fal-model-analytics','fal-serverless-usage','fal-serverless-analytics','fal-organization-usage'],
    historicalUsage:['fal-focus-invoice','fal-focus-estimate','fal-model-usage','fal-model-events','fal-model-analytics',
      'fal-serverless-usage','fal-serverless-analytics','fal-organization-usage'],balance:['fal-account-balance']},
  github:{billing:['usage_summary','ai_credit_usage',githubPersonalSummarySource,githubPersonalCreditsSource],
    usage:['usage_summary','ai_credit_usage',githubPersonalSummarySource,githubPersonalCreditsSource],
    historicalUsage:['usage_summary','ai_credit_usage',githubPersonalSummarySource,githubPersonalCreditsSource],quotas:['budgets']},
  hanzo:{billing:['hanzo-charged-usage','hanzo-invoices'],balance:['hanzo-wallet','hanzo-credit-balance'],
    resources:['hanzo-invoices','hanzo-credit-grants','hanzo-subscriptions','hanzo-spend-caps'],quotas:['hanzo-spend-caps'],
    usage:['hanzo-llm-day','hanzo-routed-accounts','hanzo-charged-usage'],historicalUsage:['hanzo-charged-usage','hanzo-llm-day']},
  gitlab:{usage:['gitlab-namespace-details','gitlab-namespace-storage',...gitlabUsageSources],resources:['gitlab-namespaces'],
    historicalUsage:gitlabUsageSources,quotas:['gitlab-namespace-details','gitlab-namespace-storage']},
  heroku:{billing:['heroku-invoices'],balance:['heroku-credits'],resources:['heroku-invoices','heroku-credits']},
  hetzner:{usage:['hetzner-configuration','hetzner-sampled-metrics'],resources:['hetzner-inventory'],
    historicalUsage:['hetzner-sampled-metrics'],quotas:['hetzner-configuration'],pricing:['hetzner-pricing']},
  hostinger:{usage:['hostinger-subscriptions','hostinger-vps-metrics','hostinger-gpu-metrics','hostinger-reach-limits'],
    resources:['hostinger-subscriptions','hostinger-vps-inventory','hostinger-gpu-inventory','hostinger-reach-inventory'],
    historicalUsage:['hostinger-vps-metrics'],quotas:['hostinger-reach-limits'],pricing:['hostinger-catalog']},
  hyperstack:{billing:['hyperstack-previous-day-cost'],usage:hyperstackResources,resources:hyperstackResources,balance:['hyperstack-credit']},
  ionos_cloud:{billing:['/billing/invoices/{yearMonth}'],historicalUsage:['/billing/invoices/{yearMonth}']},
  leaseweb:{billing:[leasewebInvoiceSource],historicalUsage:[leasewebInvoiceSource]},
  linode:{billing:['/v4/account/invoices'],balance:['/v4/account'],
    usage:['/v4/account/transfer'],quotas:['/v4/account/transfer']},
  mailgun:{usage:[...mailgunSources.usage,...mailgunSources.quotas,'mailgun-subaccounts'],
    historicalUsage:mailgunSources.usage,quotas:mailgunSources.quotas},
  mailjet:{usage:[...mailjetStatsSources,...mailjetCampaignSources,'mailjet-contacts-count','mailjet-contact-lists-count','mailjet-visible-keys-count'],
    historicalUsage:mailjetStatsSources.slice(1),resources:mailjetCampaignSources},
  mailersend:{usage:['mailersend-account','mailersend-api-quota','mailersend-daily-analytics','mailersend-domain-analytics'],
    quotas:['mailersend-account','mailersend-api-quota'],resources:['mailersend-domains'],
    historicalUsage:['mailersend-daily-analytics','mailersend-domain-analytics']},
  mailtrap:{usage:['mailtrap-sending-stats','mailtrap-marketing-stats'],
    quotas:['mailtrap-billing-usage'],resources:['mailtrap-accounts'],
    historicalUsage:['mailtrap-sending-stats','mailtrap-marketing-stats']},
  matmul_cloud:{billing:['matmul-ledger'],balance:['matmul-billing'],usage:['matmul-instances'],quotas:['matmul-billing'],
    resources:['matmul-ledger','matmul-instances'],historicalUsage:['matmul-ledger'],pricing:['matmul-offers','matmul-instances']},
  mistral:{usage:['mistral-usage-total','mistral-usage-detail'],quotas:['mistral-overage','mistral-rates','mistral-spending-limits'],
    historicalUsage:['mistral-usage-total','mistral-usage-detail','mistral-prices'],pricing:['mistral-prices'],
    resources:['mistral-usage-detail','mistral-spending-limits']},
  namesilo:{balance:['namesilo-balance'],usage:['namesilo-domains','namesilo-portfolios','namesilo-expirations','namesilo-orders','namesilo-order-details'],
    historicalUsage:['namesilo-orders','namesilo-order-details']},
  nanogpt:{billing:['nanogpt-key-usage'],balance:['nanogpt-balance'],
    usage:['nanogpt-key-usage','nanogpt-key-model-usage','nanogpt-subscription-usage','nanogpt-management-subscription'],
    historicalUsage:['nanogpt-key-usage','nanogpt-key-model-usage'],
    quotas:['nanogpt-management-keys','nanogpt-subscription-usage','nanogpt-management-subscription'],
    resources:['nanogpt-key-usage','nanogpt-key-model-usage','nanogpt-management-keys']},
  northflank:{billing:['northflank-daily-usage','northflank-invoices'],usage:['northflank-daily-usage'],
    balance:['northflank-credit-balance'],historicalUsage:['northflank-daily-usage']},
  novita:{billing:['novita-invoice','novita-payg','novita-fixed','novita-key'],balance:['novita-balance'],
    usage:['novita-llm','novita-key'],quotas:['novita-quotas'],resources:['novita-invoice','novita-llm','novita-fixed','novita-key','novita-quotas'],
    historicalUsage:['novita-invoice','novita-payg','novita-llm','novita-fixed','novita-key','novita-transactions']},
  moonshot:{billing:['moonshot-admin-daily-bills','moonshot-admin-product-bills'],balance:['moonshot-inference-balance','moonshot-admin-account'],
    usage:['moonshot-admin-usage'],quotas:['moonshot-admin-rate-limits','moonshot-admin-projects'],
    historicalUsage:['moonshot-admin-daily-bills','moonshot-admin-product-bills','moonshot-admin-usage'],
    resources:['moonshot-admin-usage','moonshot-admin-projects','moonshot-admin-product-bills']},
  openrouter:{billing:['activity'],usage:['activity'],historicalUsage:['activity'],balance:['credits']},
  plivo:{billing:['plivo-day-total'],balance:['plivo-account'],usage:plivoUsageSources,
    historicalUsage:['plivo-day-total',...plivoUsageSources]},
  postmark:{usage:['postmark-sends','postmark-overview','postmark-stream-overview','postmark-delivery'],
    historicalUsage:['postmark-sends','postmark-overview','postmark-stream-overview'],resources:['postmark-servers','postmark-streams']},
  railway:{billing:['railway-workspace'],usage:['railway-project-usage','railway-service-usage','railway-agent-daily'],
    quotas:['railway-workspace','railway-agent'],resources:['railway-project-usage','railway-service-usage'],
    historicalUsage:['railway-project-usage','railway-service-usage','railway-agent-daily']},
  resend:{usage:['resend-team-usage','resend-email-metrics','resend-domain-metrics'],quotas:['resend-team-usage'],
    historicalUsage:['resend-email-metrics','resend-domain-metrics'],resources:['resend-domain-metrics']},
  runpod:{billing:['runpod-daily-billing',...runpodResourceBilling],balance:['runpod-prepaid-balance'],resources:runpodResourceBilling,
    historicalUsage:['runpod-daily-billing',...runpodResourceBilling],quotas:['runpod-account-limits']},
  scaleway:{billing:['/billing/v2beta1/consumptions','/billing/v2beta1/taxes','/billing/v2beta1/invoices'],
    historicalUsage:['/billing/v2beta1/consumptions','/billing/v2beta1/taxes','/billing/v2beta1/invoices']},
  sendgrid:{usage:['sendgrid-stats','sendgrid-contacts','sendgrid-subuser-stats'],
    quotas:['sendgrid-credits','sendgrid-subuser-credits'],resources:['sendgrid-subusers'],
    historicalUsage:['sendgrid-stats','sendgrid-subuser-stats']},
  sentry:{usage:sentryStatsSources,resources:['sentry-inventory'],historicalUsage:sentryStatsSources},
  segment:{usage:[...segmentWorkspace,...segmentResources],historicalUsage:[...segmentWorkspace,...segmentResources],resources:segmentResources},
  siliconflow:{balance:['siliconflow-international-wallet'],resources:['siliconflow-international-models']},
  sumologic:{usage:[...sumoQuotas,sumoSources.forecast,sumoSources.scan],quotas:sumoQuotas,
    resources:[...sumoQuotas.filter(id=>id!==sumoSources.status),sumoSources.scan]},
  telnyx:{balance:[telnyxSources.balance,telnyxSources.managedBalance],usage:[telnyxSources.product],
    quotas:[telnyxSources.channels],resources:[telnyxSources.invoices,telnyxSources.managed,telnyxSources.options],
    historicalUsage:[telnyxSources.product]},
  turso:{billing:['turso-issued-invoices','turso-upcoming-invoice'],usage:['turso-org-usage','turso-database-usage'],
    quotas:['turso-plan-catalog','turso-subscription'],resources:['turso-database-inventory','turso-org-database-usage']},
  twilio:{billing:['twilio-account-usage','twilio-inclusive-usage','twilio-billing-group-usage'],
    usage:['twilio-inclusive-usage','twilio-billing-group-usage'],historicalUsage:['twilio-account-usage','twilio-inclusive-usage','twilio-billing-group-usage'],
    balance:['twilio-balance'],resources:['twilio-inclusive-usage','twilio-billing-group-usage']},
  upcloud:{billing:['upcloud-current-month-summary','upcloud-previous-month-summary'],historicalUsage:['upcloud-previous-month-summary'],
    usage:['upcloud-current-network-usage'],quotas:['upcloud-current-network-usage']},
  venice:{billing:['venice-analytics'],usage:['venice-analytics','venice-usage-history'],resources:['venice-analytics'],
    balance:['venice-balance'],quotas:['venice-balance'],historicalUsage:['venice-analytics','venice-usage-history']},
  vultr:{billing:['/v2/billing/history'],balance:['/v2/account'],usage:['/v2/account/bandwidth'],quotas:['/v2/account/bandwidth']},
  wasabi:{usage:['wasabi-account-stats','wasabi-bucket-stats'],resources:['wasabi-bucket-stats'],
    historicalUsage:['wasabi-account-stats','wasabi-bucket-stats']}
}
const liveEvidence: Readonly<Record<string,ProviderContract['verificationEvidence']>> = {
  cloudflare:[
    {feature:'billing',source:'billing',checkedAt:'2026-11-30',scope:'Account usage charges across two billing cycles',plan:null},
    {feature:'resources',source:'inventory',checkedAt:'2026-11-30',scope:'D1 database metadata',plan:null},
    {feature:'usage',source:'analytics',checkedAt:'2026-11-30',scope:'Account Workers and D1 analytics including all four added counters, and R2 operations analytics',plan:null},
    {feature:'historicalUsage',source:'analytics',checkedAt:'2026-11-30',scope:'One closed UTC day of account analytics',plan:null}
  ],
  upstash:[
    {feature:'billing',source:'redis_stats',checkedAt:'2026-11-30',scope:'Provider-reported daily and monthly Redis costs by database',plan:null},
    {feature:'usage',source:'redis_stats',checkedAt:'2026-11-30',scope:'Redis usage, open connections and key counts by database',plan:null},
    {feature:'quotas',source:'redis_detail',checkedAt:'2026-11-30',scope:'Redis database limits from the Management API',plan:null},
    {feature:'resources',source:'redis_inventory',checkedAt:'2026-11-30',scope:'Redis inventory for one account',plan:null},
    {feature:'historicalUsage',source:'redis_stats',checkedAt:'2026-11-30',scope:'One closed UTC day of Redis requests by database',plan:null}
  ],
  neon:[
    {feature:'resources',source:'inventory',checkedAt:'2026-11-30',scope:'One project in one organization',plan:null},
    {feature:'usage',source:'project_details',checkedAt:'2026-11-30',scope:'Eight current project measurements',plan:null},
    {feature:'quotas',source:'project_details',checkedAt:'2026-11-30',scope:'One reported project limit',plan:null}
  ],
  openai:[
    {feature:'billing',source:'organization_costs',checkedAt:'2026-11-30',scope:'Thirty closed UTC days of reported costs from one organization',plan:null},
    {feature:'usage',source:'organization_usage',checkedAt:'2026-11-30',scope:'Completions and embeddings from one organization',plan:null},
    {feature:'historicalUsage',source:'organization_usage',checkedAt:'2026-11-30',scope:'Automatic collection of thirty UTC days with Completions or embeddings readings',plan:null},
    {feature:'quotas',source:'spend_alerts',checkedAt:'2026-11-30',scope:'Three configured monthly notification thresholds',plan:null}
  ]
}
type Metric = Manifest['metrics'][number]
type States = Record<CapabilityKey,CapabilityState>

function unknownCapabilities(): States {
  return {billing:'unknown',usage:'unknown',quotas:'unknown',resources:'unknown',balance:'unknown',
    historicalUsage:'unknown',pricing:'unknown',nativeFocus:'unknown'}
}

type MetricMetadata = Pick<MetricDefinition,'grain'|'scope'|'aggregation'|'sourceDocsUrl'|'serviceKey'> &
  {history:boolean; semantic?:MetricDefinition['semantic']}

function metadata(provider: Manifest, metric: Metric): MetricMetadata {
  const key = metric.id.slice(provider.id.length + 1)
  const fallback: MetricMetadata = {serviceKey:provider.id,grain:'unknown',scope:'unknown',history:false,
    aggregation:metric.kind === 'period_total' || metric.kind === 'cost' ? 'none' : 'last',
    sourceDocsUrl:isPrimaryMetric(metric.id) && provider.docsUrl ? provider.docsUrl : null}
  if (provider.id === 'aws') {
    const offer = key.startsWith('free_tier_')
    return {...fallback,scope:offer ? 'resource' : 'account',grain:offer ? 'monthly' : 'instant',aggregation:'last',
      sourceDocsUrl:offer ? 'https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_freetier_GetFreeTierUsage.html' : provider.docsUrl}
  }
  if (provider.id === 'betterstack') return {...fallback,...betterstackDefinition.metadata?.[key]}
  if (provider.id === 'postmark') return {...fallback,...postmarkMetadata?.[key]}
  if (provider.id === 'resend') return {...fallback,...resendDefinition.metadata?.[key]}
  if (provider.id === 'moonshot') return {...fallback,...moonshotDefinition.metadata?.[key]}
  if (provider.id === 'algolia') return {...fallback,...algoliaDefinition.metadata?.[key]}
  if (provider.id === 'sendgrid') return {...fallback,...sendGridDefinition.metadata?.[key]}
  if (provider.id === 'deepseek') {
    const models=key.startsWith('model_')||key==='visible_models'
    const files=key.startsWith('listed_file')
    return {...fallback,grain:'instant',scope:key.startsWith('model_')?'resource':files?'unknown':'account',
      sourceDocsUrl:models?'https://api-docs.deepseek.com/api/list-models/':files?'https://api-docs.deepseek.com/api/list-files/':provider.docsUrl}
  }
  if (provider.id === 'brevo') {
    const historical=key==='daily_event_count'||key==='daily_sms_event_count'
    const sourceDocsUrl=key.startsWith('subaccount_')?'https://developers.brevo.com/reference/get-sub-account-details':
      key.startsWith('master_')?'https://developers.brevo.com/reference/get-the-details-of-requested-master-account':
      key==='daily_event_count'?'https://developers.brevo.com/reference/get-smtp-report':
      key==='daily_sms_event_count'?'https://developers.brevo.com/reference/get-transac-sms-report':
      key.startsWith('today_')?'https://developers.brevo.com/reference/get-aggregated-smtp-report':provider.docsUrl
    return {...fallback,grain:historical||key.startsWith('today_')?'daily':'instant',history:historical,
      scope:key.endsWith('_event_count')||key.startsWith('vertical_')||key.startsWith('subaccount_')||key.startsWith('master_feature_')?
        'resource':'account',aggregation:historical?'sum':'last',sourceDocsUrl}
  }
  if (provider.id === 'sentry') {
    if (key.startsWith('api_stats_')) return {...fallback,scope:'resource',grain:'instant',
      sourceDocsUrl:'https://docs.sentry.io/api/ratelimits/'}
    return {...fallback,scope:'unknown',grain:'daily',history:true,aggregation:'none',sourceDocsUrl:provider.docsUrl}
  }
  if (provider.id==='telnyx') {
    const daily=key.startsWith('daily_'),invoice=key==='invoice_paid'
    return {...fallback,scope:daily||invoice||key.startsWith('managed_')?'resource':'account',
      grain:daily?'daily':invoice?'monthly':'instant',history:daily||invoice,
      aggregation:daily?'none':'last',...(metric.unit==='money'?{semantic:'money' as const}:{}),
      sourceDocsUrl:telnyxSpec}
  }
  if (provider.id === 'mailgun') {
    const daily=key.startsWith('daily_')
    return {...fallback,scope:key==='subaccount_count'?'account':'resource',
      grain:daily?'daily':key.startsWith('monthly_')?'monthly':'instant',history:daily,aggregation:daily?'none':'last',
      sourceDocsUrl:key==='subaccount_count'?'https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/subaccounts':
        daily?'https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/metrics':provider.docsUrl}
  }
  if (provider.id === 'mailjet') {
    const daily=key.startsWith('daily_')
    const campaigns=key==='sent_campaigns_count'||key.startsWith('campaign_messages_')
    const stats=daily||key.startsWith('lifetime_')
    return {...fallback,scope:'resource',grain:daily?'daily':'instant',history:daily,aggregation:daily?'none':'last',
      sourceDocsUrl:campaigns?'https://dev.mailjet.com/openapi/openapi-mailjet/statistics/get_v3_campaignoverview':
        stats?provider.docsUrl:'https://dev.mailjet.com/docs/api-reference'}
  }
  if (provider.id === 'mailersend') {
    const dailyAnalytics=key==='daily_event_count'||key==='domain_daily_event_count'
    const requestQuota=key.startsWith('daily_request')
    return {...fallback,scope:requestQuota||key==='daily_event_count'||key==='activity_retention_days'?'account':'resource',
      grain:dailyAnalytics||requestQuota?'daily':key.startsWith('cycle_')?'unknown':'instant',history:dailyAnalytics,
      aggregation:dailyAnalytics?'none':'last',sourceDocsUrl:dailyAnalytics?'https://developers.mailersend.com/api/v1/email/analytics':
        requestQuota?provider.docsUrl:key.startsWith('domain_')?'https://developers.mailersend.com/api/v1/email/domains':
          'https://developers.mailersend.com/api/v1/account/account'}
  }
  if (provider.id === 'hetzner') {
    const daily = key.startsWith('daily_sampled_peak_')
    return {...fallback,scope:'resource',grain:daily?'daily':'instant',aggregation:daily?'max':'last',history:daily,
      sourceDocsUrl:'https://docs.hetzner.cloud/cloud.spec.json'}
  }
  if (provider.id === 'bunny') {
    const daily = key.startsWith('daily_')
    const resource = /(?:pull_zone|monthly_component|_record_amount|payment_request|invoice_available)/.test(key)
    const history = daily || /(?:_record_amount|invoice_available)/.test(key)
    return {...fallback,scope:daily ? 'unknown' : resource ? 'resource' : 'account',
      grain:daily ? 'daily' : key.startsWith('monthly_') ? 'monthly' : history ? 'unknown' : 'instant',
      aggregation:history || key.startsWith('monthly_') ? 'none' : 'last',history,
      sourceDocsUrl:daily ? provider.docsUrl : 'https://core-api-public-docs.b-cdn.net/docs/v3/public.json'}
  }
  if (provider.id === 'elevenlabs') {
    const daily = key.startsWith('daily_')
    const workspaceCost = key === 'daily_workspace_base_usage_cost'
    return {...fallback,scope:workspaceCost ? 'account' : daily || key.startsWith('subscription_') || key === 'character_refresh_period' ? 'resource' : 'unknown',
      grain:daily ? 'daily' : 'instant',aggregation:daily ? 'none' : 'last',history:daily,
      sourceDocsUrl:key === 'daily_workspace_product_credits' ? 'https://elevenlabs.io/docs/api-reference/analytics/workspace/usage' :
        daily ? 'https://elevenlabs.io/docs/api-reference/analytics/workspace/cost-usage' : provider.docsUrl}
  }
  if (provider.id === 'cloudinary') {
    const cycle = key.includes('cycle') || key === 'credits_used' || key === 'credit_limit'
    const adminRate = key.startsWith('admin_hourly_')
    return {...fallback,scope:key === 'monthly_cycle_credits_used' ? 'account' :
      key === 'credits_used' || key === 'credit_limit' ? 'unknown' : 'resource',
      grain:adminRate ? 'instant' : 'unknown',aggregation:'none',history:!adminRate,
      sourceDocsUrl:cycle ? 'https://cloudinary.com/documentation/provisioning_api#tag/Billing-Usage' :
        'https://cloudinary.com/documentation/admin_api#usage'}
  }
  if (provider.id === 'fal') {
    let doc = 'https://fal.ai/docs/platform-apis/v1/'
    if (key === 'available_credits') return {...fallback,grain:'instant',scope:'account',sourceDocsUrl:doc + 'account/billing'}
    if (key.startsWith('focus_')) doc += 'account/focus'
    else if (key.startsWith('organization_')) doc += 'organization/usage'
    else if (key.startsWith('daily_billed_') || key === 'daily_billing_events') doc += 'models/billing-events'
    else if (key.startsWith('daily_estimated_') || key.startsWith('model_usage_') || key === 'model_unit_price' ||
      key === 'model_estimated_cost') doc += 'models/usage'
    else doc += (key.startsWith('serverless_') ? 'serverless/' : 'models/') +
      (/_(?:requests|billable_seconds)$/.test(key) ? 'analytics' : 'usage')
    return {...fallback,scope:key.startsWith('daily_') ? 'account' : 'resource',
      grain:key.startsWith('focus_invoice_') ? 'unknown' : 'daily',history:true,aggregation:'none',sourceDocsUrl:doc}
  }
  if (provider.id === 'railway') {
    const daily = key.startsWith('daily_')
    const scoped = daily && !key.startsWith('daily_agent_') || key.startsWith('estimated_')
    return {...fallback,scope:scoped ? 'resource' : 'account',grain:daily ? 'daily' : 'instant',
      aggregation:daily ? 'none' : 'last',history:daily,sourceDocsUrl:'https://docs.railway.com/cli/usage'}
  }
  if (provider.id === 'mistral') {
    if (key.startsWith('standard_')) {
      const files = key.startsWith('standard_visible_file')
      return {...fallback,scope:'resource',grain:'instant',aggregation:'last',history:false,
        sourceDocsUrl:files ? 'https://docs.mistral.ai/api/endpoint/files' : 'https://docs.mistral.ai/api/endpoint/batch'}
    }
    const daily = key.startsWith('daily_')
    const price = key === 'monthly_metric_unit_price'
    const scoped = key.startsWith('daily_billing_') || key.startsWith('tokens_per_') || key.startsWith('spending_limit_') || price
    return {...fallback,scope:scoped ? 'resource' : 'account',grain:daily ? 'daily' : price ? 'monthly' : 'instant',
      aggregation:daily || price ? 'none' : 'last',history:daily || price,
      sourceDocsUrl:daily ? 'https://docs.mistral.ai/admin/admin-api/usage-metrics' : 'https://docs.mistral.ai/api/endpoint/beta/admin/billing'}
  }
  const expansion = expansionById.get(provider.id)
  if (expansion) return {...fallback,scope:'account',grain:'instant',...expansion.metadata?.[key]}
  if (provider.id === 'anthropic') {
    return {...fallback,grain:'daily',scope:'account',history:true,sourceDocsUrl:provider.docsUrl,
      aggregation:metric.kind === 'cost' ? 'sum' : fallback.aggregation}
  }
  if (provider.id === 'oci') {
    return {...fallback,grain:'daily',scope:key === 'daily_cost' ? 'account' : 'resource',aggregation:'sum',history:true}
  }
  if (provider.id === 'openai') {
    const docs = 'https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/'
    if (metric.kind === 'limit') {
      const alert = key === 'monthly_spend_alert'
      return {...fallback,grain:'instant',scope:alert ? 'resource' : 'account',
        sourceDocsUrl:docs + (alert ? 'spend_alerts/methods/list' : 'spend_limit/methods/retrieve')}
    }
    return {...fallback,grain:'daily',scope:'account',aggregation:metric.kind === 'gauge' ? 'last' : 'sum',history:true,
      sourceDocsUrl:metric.kind === 'cost' ? provider.docsUrl : docs + 'usage'}
  }
  if (provider.id === 'aiven') {
    const operation = key === 'invoice_total' ? 'OrganizationBillingInvoiceList' : key.startsWith('invoice_')
      ? 'OrganizationBillingInvoiceLinesList' : 'BillingGroupFeeBreakdownAggregate'
    return {...fallback,grain:'monthly',scope:key === 'invoice_total' || key === 'marketplace_cost' ? 'account' : 'resource',
      aggregation:key.startsWith('invoice_') ? 'sum' : 'last',history:true,
      sourceDocsUrl:'https://api.aiven.io/doc/#operation/' + operation}
  }
  if (provider.id === 'mongodb_atlas') {
    const issued = key.startsWith('issued_')
    return {...fallback,grain:'monthly',scope:/_(project|cluster)_/.test(key) ? 'resource' : 'account',
      aggregation:issued ? 'sum' : 'last',history:issued}
  }
  if (provider.id === 'posthog') {
    if (key.startsWith('daily_usage_')) {
      return {...fallback,grain:'daily',scope:'resource',history:true,semantic:'delta',
        aggregation:metric.unit === 'money' ? 'none' : 'sum',
        sourceDocsUrl:'https://posthog.com/docs/api/billing-5#retrieve-billing-usage-timeseries'}
    }
    if (key === 'native_product_usage' || key === 'native_product_usage_limit') {
      return {...fallback,scope:'resource',
        sourceDocsUrl:'https://posthog.com/docs/api/billing-5#retrieve-billing-usage-summary',
        ...(metric.kind === 'gauge' ? {semantic:'cumulative' as const} : {})}
    }
    const daily = key.startsWith('daily_')
    const account = key === 'daily_spend' || key.startsWith('current_period_')
    return {...fallback,grain:daily ? 'daily' : 'monthly',scope:account ? 'account' : 'resource',
      aggregation:daily ? 'sum' : 'last',history:daily}
  }
  if (provider.id === 'clickhouse_cloud') {
    const balance = metric.kind === 'balance'
    const account = ['daily_usage_cost','daily_inference_usage_cost','current_remaining_credits'].includes(key)
    const inference = key.includes('inference') || key === 'daily_model_usage_cost'
    const report = balance ? 'credit-balances-get' : inference ? 'inference-usage-cost-get' : 'get-organization-usage-costs'
    return {...fallback,grain:balance ? 'instant' : 'daily',scope:account ? 'account' : 'resource',
      aggregation:metric.kind === 'period_total' ? 'sum' : 'last',history:!balance,
      sourceDocsUrl:'https://clickhouse.com/docs/products/cloud/api-reference/billing/' + report,
      ...(balance ? {semantic:'gauge' as const} : {})}
  }
  if (provider.id === 'elastic_cloud') {
    const daily = key.startsWith('daily_')
    const report = daily ? 'getcostsbyinstancesv2' : 'gethistoryv1'
    return {...fallback,grain:daily ? 'daily' : key === 'paid_invoice_total' ? 'monthly' : 'instant',
      scope:['daily_consumption','prepaid_balance','prepaid_quantity'].includes(key) ? 'account' : 'resource',
      aggregation:daily ? 'sum' : 'last',history:daily || key === 'paid_invoice_total',
      sourceDocsUrl:key.startsWith('prepaid_') ? 'https://github.com/elastic/integrations/blob/main/packages/ess_billing/data_stream/credits/agent/stream/cel.yml.hbs'
        : 'https://www.elastic.co/docs/api/cloud-billing/operation/operation-' + report,
      ...(key === 'prepaid_balance' ? {semantic:'gauge' as const} : {})}
  }
  if (provider.id === 'datadog') {
    const historical = key.startsWith('historical_')
    const report = historical ? 'historical' : key === 'estimated_cost' ? 'estimated' : 'projected'
    return {...fallback,grain:'monthly',
      scope:historical && key !== 'historical_cost' ? 'resource' : 'account',aggregation:'last',history:historical,
      sourceDocsUrl:`https://docs.datadoghq.com/api/latest/usage-metering/get-${report}-cost-across-your-account/`}
  }
  if (provider.id === 'github') {
    const account = key === 'daily_metered_cost' || key.startsWith('daily_ai_')
    const budget = metric.kind === 'limit'
    const docs = 'https://docs.github.com/en/rest/billing/'
    return {...fallback,grain:budget ? 'instant' : 'daily',scope:account ? 'account' : 'resource',
      aggregation:budget ? 'last' : 'sum',history:!budget,sourceDocsUrl:budget ? docs + 'budgets' : docs + 'usage#' +
        (key.startsWith('daily_ai_') ? 'get-billing-ai-credit-usage-report-for-an-organization' : 'get-billing-usage-summary-for-an-organization'),
      ...(!budget && metric.unit === 'money' ? {semantic:'money' as const} : {})}
  }
  if (provider.id === 'digitalocean') {
    const historical = key === 'invoice_total' || key === 'daily_ledger_amount'
    const monthly = key.startsWith('month_to_date_') || key === 'invoice_total'
    const report = key === 'invoice_total' ? 'invoices_list' : key === 'daily_ledger_amount' ? 'billingHistory_list'
      : key.startsWith('prepaid_') || key.startsWith('top_up_') ? 'prepaymentConfig_get' : 'balance_get'
    return {...fallback,grain:monthly ? 'monthly' : historical ? 'daily' : 'instant',scope:historical ? 'resource' : 'account',
      aggregation:'last',history:historical,sourceDocsUrl:'https://docs.digitalocean.com/reference/api/reference/billing/#' + report}
  }
  if (provider.id === 'scaleway') {
    const invoice = key.startsWith('invoice_')
    const quantity = key === 'current_month_billed_quantity'
    return {...fallback,grain:'monthly',scope:invoice || quantity ? 'resource' : 'account',aggregation:'last',history:true,
      sourceDocsUrl:invoice ? scalewayInvoiceDocs : scalewayConsumptionDocs,
      ...(quantity ? {semantic:'cumulative' as const} : {})}
  }
  if (provider.id === 'cloudflare') {
    const service = key.replace(/^daily_/,'').match(/^(workers_ai|workers|d1|r2|kv|vectorize|images|stream)_/)?.[1]
    const common = {...fallback,scope:'account' as const,serviceKey:service ?? provider.id}
    if (key === 'd1_storage') return {...common,scope:'resource',grain:'instant',sourceDocsUrl:inventoryDocs}
    if (key.startsWith('r2_storage_')) return {...common,grain:'instant',sourceDocsUrl:r2StorageDocs}
    if (key.startsWith('r2_bandwidth_analytics_')) {
      return {...common,grain:'daily',aggregation:metric.kind === 'gauge' ? 'max' : 'sum',history:true,sourceDocsUrl:r2BandwidthDocs}
    }
    if (key.includes('analytics')) return {...common,grain:'daily',aggregation:'sum',history:true,sourceDocsUrl:analyticsDocs}
    if (key.startsWith('daily_')) return {...common,grain:'daily',aggregation:'sum',history:true,sourceDocsUrl:billingDocs}
    if ((service === 'd1' || service === 'kv') && metric.kind === 'limit') {
      return {...common,grain:'monthly',aggregation:'last',sourceDocsUrl:`https://developers.cloudflare.com/${service}/platform/pricing/`}
    }
    return {...common,grain:'monthly',aggregation:'last',sourceDocsUrl:billingDocs}
  }
  if (provider.id === 'openrouter') {
    const daily = key.startsWith('daily_')
    return {...fallback,scope:'account',grain:daily ? 'daily' : 'instant',aggregation:daily ? 'sum' : 'last',
      ...(daily && metric.unit === 'money' ? {semantic:'money' as const} : {}),
      history:daily,sourceDocsUrl:daily ? activityDocs : provider.docsUrl}
  }
  if (provider.id === 'qdrant') {
    const cluster = key.startsWith('cluster_')
    const service = cluster ? 'monitoring' : 'metering'
    return {...fallback,scope:cluster ? 'resource' : 'account',grain:cluster ? 'instant' : 'monthly',aggregation:'last',
      history:!cluster,sourceDocsUrl:'https://github.com/qdrant/qdrant-cloud-public-api/blob/main/proto/qdrant/cloud/' + service + '/v1/' + service + '.proto'}
  }
  if (provider.id === 'grafana') {
    const account = key === 'previous_month_logs_charge' || key === 'previous_month_metrics_charge'
    return {...fallback,grain:'monthly',scope:account ? 'account' : 'resource',history:true,sourceDocsUrl:provider.docsUrl}
  }
  if (provider.id === 'supabase') {
    const docs = 'https://supabase.com/docs/reference/api/'
    const source = key.startsWith('filesystem_') ? 'v1-get-disk-utilization' :
      key.startsWith('disk_autoscale_') ? 'v1-get-project-disk-autoscale-config' :
      key.startsWith('disk_') ? 'v1-get-database-disk' : key === 'selected_addons' ? 'v1-list-project-addons' :
      key === 'organization_plan_active' ? 'v1-get-an-organization' :
      metric.kind === 'limit' ? 'v1-get-organization-entitlements' : key === 'api_requests'
        ? 'v1-get-project-usage-request-count' : 'v1-get-project-usage-api-count'
    const projectDefault = key === 'function_count_limit' || key === 'realtime_concurrent_user_limit'
    return {...fallback,scope:key === 'organization_plan_active' || projectDefault ? 'resource' : metric.kind === 'limit' ? 'account' : 'project',
      grain:key.endsWith('_requests') ? 'unknown' : 'instant',
      aggregation:'last',sourceDocsUrl:docs+source}
  }
  if (provider.id === 'turso') {
    const daily = key.startsWith('daily_')
    const bill = key.includes('invoice_')
    const plan = key.startsWith('plan_')
    const docs = 'https://docs.turso.tech/api-reference/'
    const source = daily ? 'databases/usage' : bill ? 'organizations/invoices' :
      key.startsWith('subscription_') ? 'organizations/subscription' : plan || key.startsWith('active_plan_') ? 'organizations/plans' : 'organizations/usage'
    return {...fallback,scope:daily || plan || key.startsWith('cycle_') || key === 'issued_invoice_amount' ||
      key === 'subscription_active_plan' ? 'resource' : 'account',
      grain:daily ? 'daily' : metric.kind === 'period_total' ? 'monthly' : bill ? 'unknown' : 'instant',
      history:daily,aggregation:daily && metric.kind === 'period_total' ? 'sum' : bill ? 'none' : 'last',
      sourceDocsUrl:docs+source}
  }
  if (provider.id === 'twilio') {
    const group = key.startsWith('daily_group_')
    const balance = key === 'account_balance'
    const source = group ? 'https://www.twilio.com/docs/usage/billing/usage-api-guide' :
      balance ? 'https://help.twilio.com/articles/360025294494-Check-Your-Twilio-Account-Balance' :
        'https://www.twilio.com/docs/usage/api/usage-record'
    return {...fallback,scope:group || key.startsWith('daily_category_') ? 'resource' :
      key === 'daily_account_usage_cost' ? 'unknown' : 'account',grain:balance ? 'instant' : 'daily',
      history:!balance,aggregation:key.startsWith('daily_category_') || group || metric.kind === 'cost' ? 'none' : 'last',sourceDocsUrl:source}
  }
  if (provider.id === 'upstash') {
    const index = upstashIndexProducts.find(({id}) => key.startsWith(id + '_resource_'))
    if (index) {
      const daily = metric.kind === 'period_total'
      return {...fallback,scope:'resource',serviceKey:index.id,
        grain:daily ? 'daily' : metric.kind === 'cost' ? 'unknown' : 'instant',
        aggregation:daily ? 'sum' : 'last',history:daily,sourceDocsUrl:metric.kind==='limit'?index.detailsDocs:index.statsDocs}
    }
    const product = upstashProducts.find(({id}) => key.startsWith(id + '_'))
    if (product) return {...fallback,scope:'account',serviceKey:product.id,
      grain:metric.kind === 'cost' ? 'unknown' : 'instant',aggregation:'last',history:false,sourceDocsUrl:product.docs}
    if (key.startsWith('qstash_')) {
      const daily = metric.kind === 'period_total' || key === 'qstash_daily_cost'
      return {...fallback,scope:'resource',serviceKey:'qstash',grain:daily ? 'daily' :
        metric.kind === 'cost' ? 'unknown' : 'instant',aggregation:daily ? 'sum' : 'last',
        history:daily,sourceDocsUrl:metric.kind === 'limit' ? qstashInventoryDocs : qstashStatsDocs}
    }
    const completed = key.startsWith('previous_day_')
    const grain = completed || key.startsWith('daily_') ? 'daily' : key.startsWith('monthly_') ? 'monthly' : 'instant'
    return {...fallback,scope:'resource',serviceKey:'redis',grain,aggregation:completed ? 'sum' : 'last',
      ...(metric.kind === 'period_total' && !completed ? {semantic:'cumulative' as const} : {}),
      history:completed,sourceDocsUrl:metric.kind === 'limit' ? databaseDocs : provider.docsUrl}
  }
  if (provider.id === 'neon') {
    const daily = neonDailyMetrics.has(key)
    const instant = metric.kind === 'gauge' || key.endsWith('branch_storage_limit_bytes')
    return {...fallback,scope:'project',grain:daily ? 'daily' : instant ? 'instant' : 'unknown',
      aggregation:daily ? 'none' : 'last',history:daily,sourceDocsUrl:daily ? provider.docsUrl :
        'https://neon.com/docs/reference/api/projects/get-project'}
  }
  if (provider.id === 'vercel' || forecastMetrics.has(metric.id)) {
    return {...fallback,scope:metric.unit === 'units' ? 'resource' : 'account',grain:'daily',aggregation:'sum',
      ...(metric.unit === 'money' ? {semantic:'money' as const} : {}),history:true,sourceDocsUrl:provider.docsUrl}
  }
  const primary = primaryHistory[provider.id]
  if (primary && isPrimaryMetric(metric.id)) {
    const [grain,scope] = primary
    return {...fallback,grain,scope,history:true}
  }
  return fallback
}

function definition(provider: Manifest,metric: Metric): MetricDefinition {
  const {history,...meta} = metadata(provider,metric)
  const semantic = metric.kind === 'counter' ? 'cumulative' : metric.kind === 'period_total' ? 'delta' :
    metric.kind === 'cost' || metric.kind === 'balance' ? 'money' : metric.unit === 'percent' ? 'ratio' : 'gauge'
  const display = metric.kind === 'limit' ? 'quota' : ['money','money_per_hour','money_per_minute','money_per_unit'].includes(metric.unit) ? 'currency' :
    metric.kind === 'gauge' || metric.kind === 'balance' ? 'gauge' : 'counter'
  const unboundedUpstashCost = provider.id === 'upstash' && metric.id.endsWith('_reported_cost')
  const result: MetricDefinition = {key:metric.id,labelKey:metric.id,semantic,unit:metric.unit,display,...meta,
    capabilities:{history,forecast:forecastMetrics.has(metric.id),alert:metric.kind === 'cost' && !unboundedUpstashCost}}
  validateMetricDefinition(result)
  return result
}

const contracts = new Map<string,ProviderContract>()
export function findProviderContract(id: string): ProviderContract | undefined {
  const existing = contracts.get(id)
  if (existing) return existing
  const provider = findProvider(id)
  if (!provider) return undefined
  const capabilities: States = {...unknownCapabilities(),billing:'unsupported',usage:'unsupported',
    quotas:'unsupported',balance:'unsupported',historicalUsage:'unsupported'}
  const legacy = {cost:'billing',usage:'usage',quota:'quotas',balance:'balance'} as const
  for (const cap of provider.capabilities) {
    if (cap !== 'subscription') capabilities[legacy[cap]] = 'supported'
  }
  if (organizationBillingProviders.has(id) || expansionById.get(id)?.resources || id==='algolia' || id==='sendgrid' ||
    ['aws','oci','qdrant','circleci','cloudflare','gitlab','heroku','supabase','upstash','neon','vercel','hetzner','sentry','postmark',
      'betterstack','brevo','bunny','cloudinary','deepseek','elevenlabs','fal','mailersend','mailjet','mistral','moonshot','railway','resend','turso','twilio'].includes(id)) capabilities.resources = 'supported'
  if (provider.metrics.some(metric => priceMetrics.has(metric.id))) capabilities.pricing = 'supported'
  if (id === 'vercel' || id === 'fal') capabilities.nativeFocus = 'supported'
  if (id === 'ionos_cloud' || id === 'scaleway' || id === 'leaseweb' || id === 'linode' || id === 'northflank' || id === 'vultr') {
    capabilities.resources = 'unsupported'
    capabilities.nativeFocus = 'unsupported'
  }
  if (['aircloud','apify','atlas_cloud','betterstack','brightdata','dnsimple','grafana','heroku','hyperstack','matmul_cloud','mistral','novita','railway','runpod','upcloud',
    'venice'].includes(id)) capabilities.nativeFocus = 'unsupported'
  if (id === 'apify') capabilities.resources = 'unsupported'
  if (['algolia','brevo','cloudflare','oci','mailgun','mailersend','mailjet','moonshot','resend','sendgrid'].includes(id) || organizationBillingProviders.has(id) ||
    expansionById.get(id)?.history || Object.hasOwn(primaryHistory,id) || supplementalAdapters.get(id)?.some(a => a.history)) {
    capabilities.historicalUsage = 'supported'
  }
  const verificationEvidence = liveEvidence[id] ?? []
  const verificationByCapability: Partial<Record<CapabilityKey,VerificationLevel>> = {}
  for (const key of capabilityKeys) {
    if (capabilities[key] === 'supported') verificationByCapability[key] = 'experimental'
  }
  for (const evidence of verificationEvidence) verificationByCapability[evidence.feature] = 'beta'
  if ([...operationsProviders,...workspaceProviders,...accountProviders,'aimlapi','algolia','bulksms','cloudconvert','convertapi','deepseek','dynadot','mailtrap','moonshot','namesilo','pdfco','segment','sendgrid','siliconflow','sumologic'].includes(id)) {
    for (const key of capabilityKeys) {
      if (verificationByCapability[key] === undefined) {
        capabilities[key]='unsupported'
        verificationByCapability[key]='planned'
      }
    }
    if (id==='siliconflow') {
      capabilities.usage='unsupported'
      verificationByCapability.usage='planned'
    }
  }
  if (['brevo','postmark','resend'].includes(id)) {
    for(const key of ['billing','pricing','nativeFocus'] as const){
      capabilities[key]='unsupported'
      verificationByCapability[key]='planned'
    }
    if(id!=='brevo') verificationByCapability.balance='planned'
    if(id==='postmark') verificationByCapability.quotas='planned'
  }
  if (['dataforseo','hanzo','nanogpt'].includes(id)) {
    capabilities.nativeFocus='unsupported'
    verificationByCapability.nativeFocus='planned'
    if (id==='dataforseo') verificationByCapability.billing='planned'
    else {
      capabilities.pricing=id==='nanogpt'?'unknown':'unsupported'
      verificationByCapability.pricing='planned'
    }
  }
  if (['bird','plivo','telnyx'].includes(id)) {
    capabilities.nativeFocus='unsupported'
    capabilities.pricing='unsupported'
    verificationByCapability.nativeFocus='planned'
    verificationByCapability.pricing='planned'
    if (id==='plivo') verificationByCapability.quotas='planned'
    else verificationByCapability.billing='planned'
  }
  if (['mailersend','mailgun','mailjet'].includes(id)) {
    capabilities.nativeFocus='unsupported'
    capabilities.pricing='unsupported'
    for (const key of ['billing','balance','pricing','nativeFocus'] as const) verificationByCapability[key]='planned'
    if(id==='mailjet') verificationByCapability.quotas='planned'
  }
  if (id === 'aws' || id === 'vast_ai' || id === 'neon') verificationByCapability.billing = 'planned'
  if (id === 'scaleway') {
    for (const key of ['resources','quotas','balance','nativeFocus'] as const) verificationByCapability[key] = 'planned'
  }
  if (id === 'grafana') verificationByCapability.nativeFocus = 'planned'
  if (['aircloud','apify','atlas_cloud','betterstack','brightdata','dnsimple','heroku','hyperstack','ionos_cloud','leaseweb','matmul_cloud','mistral','northflank',
    'novita','railway','runpod','upcloud','venice'].includes(id)) verificationByCapability.nativeFocus = 'planned'
  if (id === 'mistral') verificationByCapability.billing = 'planned'
  if (id === 'cloudinary' || id === 'wasabi') {
    capabilities.nativeFocus = 'unsupported'
    for (const key of ['billing','balance','pricing','nativeFocus'] as const) verificationByCapability[key] = 'planned'
  }
  if (id === 'wasabi' || id === 'fal') verificationByCapability.quotas = 'planned'
  if (['supabase','turso','twilio'].includes(id)) {
    capabilities.nativeFocus = 'unsupported'
    verificationByCapability.nativeFocus = 'planned'
    verificationByCapability.pricing = 'planned'
  }
  if (id === 'supabase') {
    for (const key of ['billing','balance','historicalUsage'] as const) verificationByCapability[key] = 'planned'
  }
  if (id === 'turso') verificationByCapability.balance = 'planned'
  if (['bunny','elevenlabs','gandi'].includes(id)) {
    capabilities.nativeFocus = 'unsupported'
    verificationByCapability.nativeFocus = 'planned'
  }
  if (['circleci','gitlab','sentry'].includes(id)) {
    for (const key of ['billing','balance','pricing','nativeFocus'] as const) {
      capabilities[key] = 'unsupported'
      verificationByCapability[key] = 'planned'
    }
  }
  if (['civo','hetzner','hostinger'].includes(id)) {
    for (const key of ['billing','balance','nativeFocus'] as const) {
      capabilities[key] = 'unsupported'
      verificationByCapability[key] = 'planned'
    }
  }
  if (id === 'civo') verificationByCapability.pricing = 'planned'
  if (id === 'circleci' || id === 'sentry') verificationByCapability.quotas = 'planned'
  if (id === 'circleci') verificationByCapability.historicalUsage = 'planned'
  if (id === 'gandi') {
    for (const key of ['billing','historicalUsage','pricing','quotas'] as const) verificationByCapability[key] = 'planned'
  }
  if (id === 'elevenlabs') {
    verificationByCapability.balance = 'planned'
    verificationByCapability.pricing = 'planned'
  }
  if (id === 'twilio') verificationByCapability.quotas = 'planned'
  if (id === 'aircloud') verificationByCapability.quotas = 'planned'
  if (id === 'railway' || id === 'betterstack' || id === 'mistral') verificationByCapability.balance = 'planned'
  if (id === 'atlas_cloud' || id === 'heroku' || id === 'novita') {
    for (const key of ['pricing','quotas','usage'] as const) {
      if (capabilities[key] !== 'supported') verificationByCapability[key] = 'planned'
    }
  }
  if (id === 'heroku') verificationByCapability.historicalUsage = 'planned'
  if (id === 'apify') {
    for (const key of ['resources','balance'] as const) verificationByCapability[key] = 'planned'
  }
  if (id === 'dnsimple') {
    for (const key of ['quotas','balance','pricing'] as const) verificationByCapability[key] = 'planned'
  }
  if (id === 'hyperstack') {
    verificationByCapability.historicalUsage = 'planned'
    verificationByCapability.quotas = 'planned'
  }
  if (id === 'northflank') {
    for (const key of ['resources','quotas','pricing'] as const) verificationByCapability[key] = 'planned'
  }
  const browserAuth = ['bitly','brevo','cloudconvert','firecrawl','pagerduty','resend','scrapingbee','sumologic'].includes(id) ? ['oauth_authorization_code'] : []
  const contract: ProviderContract = {id,name:provider.name,sdkVersion:provider.sdkVersion,adapterVersion:provider.version,
    authMethods:[...new Set([...provider.connections.map(method => method.kind),...browserAuth])],docsUrl:provider.docsUrl,capabilities,
    verification:verificationEvidence.length ? 'beta' : 'experimental',
    ...(providerAccessRequirements[id] ? {accessRequirements:providerAccessRequirements[id]} : {}),
    verificationByCapability,verificationEvidence,metrics:provider.metrics.map(metric => definition(provider,metric))}
  contracts.set(id,contract)
  return contract
}

/** Evidence from a single collection. Only explicit source outcomes can classify an empty response. */
export function discoverConnectionCapabilities(id: string,page: CollectionPage,kind: 'snapshot'|'history' = 'snapshot'): CapabilityReport {
  const states = unknownCapabilities()
  const provider = findProvider(id)
  if (!provider || provider.synthetic) return states
  if (id === 'github' && page.sources?.some(source => source.id === githubPersonalSummarySource || source.id === githubPersonalCreditsSource)) {
    states.quotas = 'unsupported'
  }
  if (id === 'mistral') {
    const files = page.sources?.find(source => source.id === 'mistral-standard-files')
    const batches = page.sources?.find(source => source.id === 'mistral-standard-batches')
    if (files || batches) {
      for (const key of ['billing','balance','quotas','pricing','historicalUsage','nativeFocus'] as const) states[key] = 'unsupported'
      if ([files,batches].some(source=>source && source.status !== 'unavailable')) states.usage = states.resources = 'supported'
      else if (files?.restriction === 'plan_required' && batches?.restriction === 'plan_required') {
        states.usage = states.resources = 'plan_required'
      } else if (files?.error === 'unauthorized' && batches?.error === 'unauthorized') {
        states.usage = states.resources = 'permission_required'
      }
      return states
    }
  }
  if (id === 'apify' || id === 'fastly' || id === 'ionos_cloud' || id === 'leaseweb' || id === 'linode' || id === 'northflank' || id === 'vultr') states.resources = 'unsupported'
  else if (page.resources !== undefined && id !== 'dataforseo') states.resources = 'supported'
  if (id === 'cloudinary') {
    if (page.sources?.some(source => ['billing_usage','billing_usage_previous_year','admin_usage','admin_usage_history'].includes(source.id) &&
        source.status !== 'unavailable')) states.usage = 'supported'
    if (page.historicalObservations?.length || kind === 'history' && states.usage === 'supported') states.historicalUsage = 'supported'
    if (page.historicalObservations?.some(point => point.coverage === 'resource')) states.resources = 'supported'
  }
  if (id === 'supabase' && page.sources?.some(source =>
    source.id.endsWith('/supabase-entitlements') && source.error === 'unauthorized')) states.quotas = 'permission_required'
  if (id === 'neon') {
    const source = page.sources?.find(({id}) => id === 'consumption')
    if (source?.restriction === 'plan_required') states.historicalUsage = 'plan_required'
    else if (source && source.status !== 'unavailable') states.historicalUsage = 'supported'
    else if (source?.error === 'unauthorized') states.historicalUsage = 'permission_required'
  }
  if (id === 'posthog') {
    if (page.sources?.some(source => source.id === 'native_usage' && source.error === 'unauthorized')) states.usage = 'permission_required'
    if (kind === 'history') {
      const sources = page.sources?.filter(({id}) => ['daily_usage','project_usage','daily_spend','project_spend'].includes(id)) ?? []
      if (sources.length && sources.every(source => source.error === 'unauthorized')) states.historicalUsage = 'permission_required'
    }
  }
  for (const key of capabilityKeys) {
    const keys = billingSources[id]?.[key]
    if (!keys || (['aimlapi','aircloud','algolia','apify','atlas_cloud','betterstack','brightdata','dnsimple','dynadot','fal','scaleway','fastly','gitlab','ionos_cloud','leaseweb','matmul_cloud','mistral','northflank',
      'bird','brevo','bulksms','convertapi','dataforseo','hanzo','mailersend','mailgun','mailjet','mailtrap','moonshot','namesilo','nanogpt','novita','plivo','postmark','railway','resend','runpod','segment','sendgrid','sentry','telnyx','twilio','venice','wasabi'].includes(id) &&
        key === 'historicalUsage' && kind !== 'history')) continue
    const scopedSources = ['aimlapi','bitly','brevo','getblock','dataforseo','gitlab','hetzner','hostinger','mailersend','mailtrap','namesilo','postmark','scraperapi','sendgrid','sentry','telnyx'].includes(id)
    const reports = page.sources?.filter(source => keys.some(key => source.id === key || scopedSources &&
      (source.id.endsWith('/'+key) || source.id.startsWith(key+'/')))) ?? []
    // Report success alone cannot establish which measurements were returned.
    const requiresMetric = id === 'digitalocean' && key === 'quotas' || (id === 'linode' || id === 'vultr') && key !== 'billing' ||
      id === 'upcloud' && (key === 'usage' || key === 'quotas') || id === 'northflank' && key === 'usage' ||
      id === 'runpod' && (key === 'balance' || key === 'quotas') ||
      id === 'apify' && (key === 'usage' || key === 'quotas' || key === 'pricing') ||
      id === 'venice' && (key === 'usage' || key === 'resources' || key === 'quotas') ||
      id === 'atlas_cloud' && key === 'resources' || id === 'heroku' && (key === 'balance' || key === 'resources') ||
      id === 'novita' && (key === 'usage' || key === 'quotas' || key === 'resources') ||
      id === 'betterstack' && (key === 'quotas' || key === 'pricing' || key === 'resources') ||
      id === 'mistral' && (key === 'quotas' || key === 'pricing' || key === 'resources') ||
      id === 'railway' && (key === 'quotas' || key === 'resources') ||
      id === 'aircloud' && (key === 'pricing' || key === 'resources') ||
      id === 'brightdata' && (key === 'pricing' || key === 'resources') ||
      id === 'bunny' && (key === 'balance' || key === 'billing' || key === 'usage') ||
      id === 'elevenlabs' && (key === 'billing' || key === 'quotas') ||
      ['gandi','bird'].includes(id) && key === 'balance' ||
      id === 'civo' && key === 'quotas' ||
      id === 'gitlab' && key === 'quotas' ||
      ['bird','bulksms','mailersend','mailgun','mailtrap','sendgrid','telnyx'].includes(id) && key === 'quotas' ||
      id==='aimlapi'&&['billing','balance','quotas'].includes(key) ||
      id==='dynadot'&&['balance','quotas'].includes(key) ||
      ['bulksms','cloudconvert','pdfco'].includes(id)&&key==='balance' ||
      ['cloudconvert','convertapi'].includes(id)&&key==='resources' ||
      ['hetzner','hostinger'].includes(id) && (key === 'quotas' || key === 'pricing') ||
      id === 'matmul_cloud' && (key === 'billing' || key === 'usage' || key === 'quotas' || key === 'pricing' || key === 'resources') ||
      id === 'dataforseo' && ['quotas','pricing'].includes(key) ||
      id === 'hanzo' && ['billing','balance','quotas','resources'].includes(key) ||
      id === 'nanogpt' && ['billing','balance','quotas','resources','usage'].includes(key) ||
      id === 'brevo' && ['balance','quotas'].includes(key) || id === 'resend' && key==='quotas' ||
      ['deepseek','siliconflow'].includes(id) && key==='balance' || id==='moonshot' && ['billing','balance','quotas','usage','resources'].includes(key) ||
      ['segment','sumologic'].includes(id) && (key==='usage'||key==='quotas'||key==='resources') || id==='algolia'&&key==='resources' ||
      operationsProviders.includes(id)&&['usage','resources','quotas','historicalUsage'].includes(key) ||
      workspaceProviders.includes(id)&&['usage','resources','quotas','historicalUsage','balance','pricing'].includes(key) ||
      accountProviders.includes(id)&&['billing','usage','resources','quotas','historicalUsage','balance','pricing'].includes(key)
    const acceptEmpty = id !== 'elastic_cloud' || key !== 'balance'
    if (!requiresMetric && reports.some(source => source.status === 'available' || (acceptEmpty && source.status === 'no_data'))) states[key] = 'supported'
    else if (reports.some(source => source.restriction === 'plan_required')) states[key] = 'plan_required'
    else if (reports.some(source => source.error === 'unauthorized')) states[key] = 'permission_required'
  }
  if (id === 'cloudflare') {
    // Optional R2 reads contribute through observations. A denied R2 source leaves aggregate evidence alone.
    const sources: Readonly<Record<string,CapabilityKey>> = {inventory:'resources',analytics:'usage',billing:'billing'}
    for (const source of page.sources ?? []) {
      if (!Object.hasOwn(sources,source.id)) continue
      const capability = sources[source.id]!
      if (source.status !== 'unavailable') states[capability] = 'supported'
      else if (source.error === 'unauthorized') states[capability] = 'permission_required'
    }
  }
  for (const point of page.observations) {
    if (['money','money_per_hour','money_per_minute','money_per_unit'].includes(point.unit) && !point.currency) continue
    if (point.source !== 'api' || !provider.metrics.some(metric => metric.id === point.metricId && metric.kind === point.kind)) continue
    if (point.metricId === 'vultr.pending_charges') continue
    if (point.metricId.startsWith('sentry.api_stats_')) continue
    if (id==='compute_network'&&['model_available','catalog_model_count','remaining_credits','deposited_credits'].includes(point.metricId.slice(id.length+1))){
      if(point.coverage==='resource')states.resources='supported'
      continue
    }
    if (id==='getblock'&&point.metricId.endsWith('compute_units_remaining')){
      states.balance='supported'
      continue
    }
    if (point.metricId==='serpex.requests_per_second_remaining') {
      states.quotas='supported'
      continue
    }
    if (['scraperapi.plan_selected','searchapi.subscription_period_active','searchapi.automatic_early_renewal_enabled',
      'serpapi.account_active'].includes(point.metricId)) continue
    if (point.metricId==='serpapi.plan_tier'||point.metricId==='serpapi.renewal_scheduled') {
      states.resources='supported'
      continue
    }
    if (scrapingProviders.includes(id) &&
        /^(?:scraperapi\.(?:parsers|parser_state|parser_version|projects|project_scheduling_enabled|project_jobs|job_state)|scrapingant\.(?:plan_tier|subscription_period)|scrapingbee\.renewal_scheduled)$/.test(point.metricId)) {
      states.resources = 'supported'
      continue
    }
    if (point.metricId==='tavily.daily_org_segment_paygo_cost'){
      states.resources='supported'
      continue
    }
    if (id==='deepseek' && !point.metricId.startsWith('deepseek.listed_file') && point.kind!=='balance' ||
        id==='siliconflow' && point.kind!=='balance') {
      if (point.coverage==='resource') states.resources='supported'
      continue
    }
    if (id==='moonshot' && point.kind==='gauge' && point.unit==='money') {
      if (point.metricId==='moonshot.daily_product_fee') {
        states.billing='supported'
        states.resources='supported'
        if (kind==='history') states.historicalUsage='supported'
      }
      continue
    }
    if (id === 'posthog' && point.metricId.startsWith('posthog.daily_usage_')) {
      states.usage = 'supported'
      states.historicalUsage = 'supported'
      states.resources = 'supported'
      continue
    }
    const creditCounter = id === 'openrouter' && (point.metricId === 'openrouter.credits_purchased' || point.metricId === 'openrouter.credits_used') ||
      id === 'northflank' && !point.periodStart && point.unit === 'money' || point.metricId === 'hyperstack.credit_threshold'
    const pricing = priceMetrics.has(point.metricId)
    const billingDetail = ['apify','atlas_cloud','bunny','dnsimple','elevenlabs','heroku','hyperstack','ionos_cloud','leaseweb','northflank','novita','posthog','runpod','scaleway','venice'].includes(id) &&
      point.unit === 'money' || point.metricId === 'runpod.current_spend_rate'
    if (pricing) states.pricing = 'supported'
    if (pricing && ['serpapi','compute_network','getblock','pdfshift','aircloud','apify','betterstack','brightdata','dataforseo','hetzner','hostinger','matmul_cloud','mistral'].includes(id)) continue
    if (id==='getblock'&&point.kind==='gauge'&&!/^getblock\.webhook_(addresses_used|delivered_total|failed_total|rate_limited_total|window_delivered|window_failed)$/.test(point.metricId)){
      if(point.coverage==='resource')states.resources='supported'
      if(point.metricId==='getblock.webhook_addresses_unlimited'&&point.value==='1')states.quotas='supported'
      continue
    }
    if (id === 'linode' && point.unit === 'money' && point.kind === 'gauge') continue
    // Provider grant and wallet readings do not establish spend or usage capability.
    if (id === 'heroku' && point.metricId.startsWith('heroku.credit_grant_')) {
      if (point.metricId === 'heroku.credit_grant_balance') states.balance = 'supported'
      states.resources = 'supported'
      continue
    }
    if (id === 'atlas_cloud' && point.metricId.startsWith('atlas_cloud.credit_line_')) continue
    if (id === 'novita' && point.metricId.startsWith('novita.monthly_transaction_')) continue
    if (id === 'dataforseo' && point.metricId === 'dataforseo.total_deposits') {
      states.balance = 'supported'
      continue
    }
    if (id === 'hanzo' && /^hanzo\.(?:invoice|grant)_/.test(point.metricId)) {
      if (point.metricId.startsWith('hanzo.invoice_')) states.billing = 'supported'
      states.resources = 'supported'
      continue
    }
    if (id === 'hanzo' && point.metricId.startsWith('hanzo.cap_')) {
      if (['hanzo.cap_threshold','hanzo.cap_rate_limit'].includes(point.metricId)) states.quotas = 'supported'
      states.resources = 'supported'
      continue
    }
    if (['mailtrap.accessible_accounts','sendgrid.visible_subusers','sendgrid.subuser_disabled'].includes(point.metricId)) {
      states.resources = 'supported'
      continue
    }
    if (['bulksms.daily_messages_remaining','sendgrid.emails_remaining','sendgrid.subuser_credits_remaining',
      'sendgrid.subuser_credits_unlimited'].includes(point.metricId)) {
      states.quotas = 'supported'
      continue
    }
    if (['sendgrid.account_paid','sendgrid.sender_reputation'].includes(point.metricId)) continue
    if (point.metricId==='convertapi.account_active') continue
    if (id==='aimlapi'&&['visible_keys','key_disabled','auto_topup_enabled','auto_topup_threshold','auto_topup_amount','low_balance','low_balance_threshold']
      .includes(point.metricId.slice(id.length+1))) {
      if (point.metricId==='aimlapi.visible_keys'||point.metricId==='aimlapi.key_disabled') states.resources='supported'
      continue
    }
    if (point.metricId === 'nanogpt.subscription_active') continue
    if (id === 'gandi' && !point.metricId.startsWith('gandi.domain_') && point.kind !== 'balance') continue
    if (point.metricId === 'bunny.monthly_pull_zone_bandwidth_unlimited' ||
        ['pagerduty.allocated_seats','tavily.key_used','getblock.webhook_addresses_used'].includes(point.metricId) &&
          point.quotaLimitKind === 'unlimited') states.quotas = 'supported'
    if (['aircloud','brightdata','matmul_cloud'].includes(id) && point.kind === 'gauge' &&
        (point.unit === 'money' || point.unit === 'money_per_hour' || /(?:_enabled|_available|_frozen|_verified)$/.test(point.metricId))) {
      if (point.coverage === 'resource') states.resources = 'supported'
      continue
    }
    if ((id === 'mistral' || id === 'railway') && point.unit === 'money' && point.kind !== 'limit' &&
        point.metricId !== 'railway.current_period_resource_cost') continue
    if (id === 'upcloud' && (point.metricId === 'upcloud.network_quota_hourly_increase_bytes' ||
        point.kind === 'limit' && point.quality === 'estimated')) continue
    const key = point.kind === 'limit' ? 'quotas' : point.kind === 'balance' || creditCounter ? 'balance' :
      isCostObservation(point) || billingDetail ? 'billing' : 'usage'
    states[key] = 'supported'
    if (point.coverage === 'resource' && states.resources !== 'unsupported' && id !== 'github' && id !== 'scaleway') states.resources = 'supported'
    if (kind === 'history' || (['pagerduty','saucelabs','bitly','pdfshift','tavily','firecrawl','searchapi'].includes(id))&&point.reportedDate!==undefined&&
      point.metricId.startsWith(id+'.daily_')) states.historicalUsage = 'supported'
    if (id === 'vercel') states.nativeFocus = 'supported'
  }
  return states
}
