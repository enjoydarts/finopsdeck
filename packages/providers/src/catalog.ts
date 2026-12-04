import {railwayMaxSnapshotRequests} from '../railway/adapter.ts'
import {betterstackDefinition} from '../betterstack/definition.ts'
import type { Capability, CredentialField, Manifest } from '../../plugin-sdk/src/types.ts'
import type { ProviderDefinition } from './provider-registration.ts'
import { validateManifests } from '../../plugin-sdk/src/validation.ts'
import { ociUsageOrigins } from '../../plugin-sdk/src/oci-usage.ts'
import { datadogOrigins } from '../../plugin-sdk/src/datadog-sites.ts'
import { clickHouseCloudMetrics } from '../clickhouse_cloud/metrics.ts'
import { expansionDefinitions } from '../expansion/definitions.ts'
import { platformMetrics } from './platform-metrics.ts'
import { priorityMetrics } from './priority-metrics.ts'
import { serviceMetrics } from './service-metrics.ts'
import { mailAccountMetrics } from './mail-account-metrics.ts'
import { supplementalAdapters } from './supplemental-adapters.ts'
import { digitalOceanBillingRequestBudget } from './digitalocean-billing.ts'
import { scalewayBillingRequestBudget } from '../scaleway/billing.ts'
import { githubMaxSnapshotRequests, githubPersonalSummaryUrl } from '../github/billing.ts'
import { cloudinaryOrigins } from '../../plugin-sdk/src/cloudinary.ts'
import { sentryOrigins } from '../../plugin-sdk/src/sentry.ts'
import { hetznerMetrics } from '../hetzner/definition.ts'
import { mailgunOrigins } from '../../plugin-sdk/src/mailgun.ts'
import { mailgunMaxRequests } from '../mailgun/adapter.ts'
import {brevoMetrics} from '../brevo/definition.ts'
import {posthogHistoryMetrics} from '../posthog/history-meters.ts'
import {postmarkMetrics} from '../postmark/definition.ts'
import {resendDefinition} from '../resend/definition.ts'
import {deepseekMetrics} from '../deepseek/definition.ts'
import {moonshotDefinition} from '../moonshot/definition.ts'
import {algoliaDefinition} from '../algolia/definition.ts'
import {sendGridDefinition} from '../sendgrid/definition.ts'
import {deepseekFilesMaxPages} from '../../plugin-sdk/src/ai-account-reads.ts'
import {upstashProductMetrics} from './upstash-products.ts'
import {qstashMetrics} from './upstash-qstash.ts'
import {upstashIndexMetrics} from './upstash-index-resources.ts'
import {cloudflareDbStorageMeters,cloudflareWorkersPaidMeters} from '../cloudflare/workers-paid-meters.ts'

const apiKey: CredentialField = {id:'apiKey', kind:'secret', labelKey:'apiKey', required:true}
const githubOrganization: CredentialField = {id:'organization',kind:'text',labelKey:'organization',required:true}
const githubUsername: CredentialField = {id:'username',kind:'text',labelKey:'username',required:true}
const githubOrganizationDocs = 'https://docs.github.com/en/rest/billing/usage#get-billing-ai-credit-usage-report-for-an-organization'
const vercelOrganizationId: CredentialField = {id:'organizationId',kind:'text',labelKey:'organizationId',required:true}
const vercelTeamId: CredentialField = {id:'teamId',kind:'text',labelKey:'teamId',required:true}
const vercelBillingDocs = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges'
const twilioLegacyFields: readonly CredentialField[] = [
  {id:'accountSid',kind:'text',labelKey:'accountSid',required:true},apiKey
]
const twilioBillingGroupFields: readonly CredentialField[] = [
  {id:'billingGroupId',kind:'text',labelKey:'billingGroupId',required:true},
  {id:'clientId',kind:'text',labelKey:'clientId',required:true},
  {id:'clientSecret',kind:'secret',labelKey:'clientSecret',required:true}
]
const twilioBalanceDocs = 'https://help.twilio.com/articles/360025294494-Check-Your-Twilio-Account-Balance'
const twilioUsageDocs = 'https://www.twilio.com/docs/usage/billing/usage-api-guide'
const upstashFields: readonly CredentialField[] = [
  {id:'email', kind:'text', labelKey:'email', required:true}, apiKey
]
const primaryMetrics = new Set<string>()
export function isPrimaryMetric(key: string): boolean {
  return primaryMetrics.has(key)
}
function manifest(def: ProviderDefinition): Manifest {
  for (const [key] of def.metrics) primaryMetrics.add(def.id + '.' + key)
  const synthetic = def.auth === 'manual'
  const fields = def.fields ?? (synthetic ? [] : [apiKey])
  const reports = supplementalAdapters.get(def.id) ?? []
  const metrics = [
    ...def.metrics, ...(platformMetrics[def.id] ?? []), ...(priorityMetrics[def.id] ?? []),
    ...(serviceMetrics[def.id] ?? []), ...(mailAccountMetrics[def.id] ?? [])
  ]
  const capabilities = [...new Set<Capability>([
    ...def.capabilities,
    ...metrics.map(([,unit,kind]): Capability =>
      kind === 'limit' ? 'quota' : kind === 'cost' ? 'cost' : kind === 'balance' ? 'balance'
        : unit === 'money' && def.capabilities.includes('cost') ? 'cost' : 'usage')
  ])]
  const additionalScopes: Record<string,readonly string[]> = {
    aws: ['freetier:GetFreeTierUsage'], qdrant: ['read:payment_information'],
    supabase: ['organizations_read','organization_projects_read','analytics_usage_read','infra_add_ons_read','organization_admin_read'],
    fal: ['auth:keys:read','account:users:read'],
    mailersend: ['analytics_read','domains_read']
  }
  const origins = typeof def.origin === 'string' ? [def.origin] : def.origin ?? []
  const allowedOrigins = [...new Set([...origins,...reports.flatMap(report => report.origin ? [report.origin] : [])])]
  return {
    id:def.id, name:def.name, version:'1.0.0', sdkVersion:'1', category:def.category, docsUrl:def.docsUrl,
    verification:'fixture_tested', synthetic, capabilities, allowedOrigins, fields,
    connections:def.connections ?? [{id:def.auth, kind:def.auth, recommended:true, fields, scopes:[...(def.scopes ?? []),...(additionalScopes[def.id] ?? [])],
      docsUrl:def.docsUrl, risk:def.risk}],
    jobs:[{id:'snapshot', intervalSeconds:3600, minIntervalSeconds:def.minIntervalSeconds ?? 300,
      maxRequests:synthetic ? 0 : def.maxRequests ?? 1 + reports.length, capabilities}],
    metrics:metrics.map(([key,unit,kind]) => ({id:def.id + '.' + key,unit,kind}))
  }
}

export const providerCatalog: readonly Manifest[] = [
  ...expansionDefinitions.map(manifest),
  manifest({
    id:'fixture', name:'Synthetic fixture', category:'testing', docsUrl:'',
    capabilities:['balance'], auth:'manual', risk:'read_only', metrics:[['sample_balance','money','balance']]
  }),
  manifest({
    id:'aws', name:'AWS', category:'cloud', docsUrl:'https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_freetier_GetAccountPlanState.html',
    origin:'https://freetier.us-east-1.api.aws', capabilities:['balance'], auth:'aws_sigv4', risk:'read_only', maxRequests:8, scopes:['freetier:GetAccountPlanState'],
    fields:[{id:'accessKeyId',kind:'text',labelKey:'accessKeyId',required:true},
      {id:'secretAccessKey',kind:'secret',labelKey:'secretAccessKey',required:true},
      {id:'sessionToken',kind:'secret',labelKey:'sessionToken',required:false}],
    metrics:[['free_plan_credits','money','balance']]
  }),
  manifest({
    id:'oci', name:'Oracle Cloud Infrastructure', category:'cloud',
    docsUrl:'https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm',
    origin:ociUsageOrigins, capabilities:['cost'], auth:'oci_signing_key', risk:'broad', scopes:['USAGE_REPORT_READ'], maxRequests:9,
    fields:[...['tenancyOcid','userOcid','fingerprint','region'].map(id => ({id,labelKey:id,kind:'text' as const,required:true})),
      {id:'privateKey',labelKey:'privateKey',kind:'secret',required:true,format:'pem'}],
    metrics:[['daily_cost','money','cost'],['daily_service_cost','money','cost'],['daily_resource_cost','money','cost']]
  }),
  manifest({
    id:'aiven',name:'Aiven',category:'database',docsUrl:'https://api.aiven.io/doc/',origin:'https://api.aiven.io',
    capabilities:['cost'],auth:'api_token',risk:'read_only',scopes:['organization:billing:read'],maxRequests:16,
    fields:[{id:'organizationId',labelKey:'organizationId',kind:'text',required:true},apiKey],
    metrics:[['invoice_total','money','cost'],['invoice_project_cost','money','cost'],['invoice_service_cost','money','cost'],
      ['marketplace_cost','money','cost'],['marketplace_project_cost','money','cost'],['marketplace_service_cost','money','cost']]
  }),
  manifest({
    id:'mongodb_atlas',name:'MongoDB Atlas',category:'database',origin:'https://cloud.mongodb.com',
    docsUrl:'https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-listorginvoices',
    capabilities:['cost'],auth:'oauth_client_credentials',risk:'read_only',scopes:['Organization Billing Viewer'],maxRequests:8,
    fields:[{id:'organizationId',labelKey:'organizationId',kind:'text',required:true},
      {id:'clientId',labelKey:'clientId',kind:'text',required:true},
      {id:'clientSecret',labelKey:'clientSecret',kind:'secret',required:true}],
    metrics:[['pending_charges','money','cost'],['pending_credits','money','period_total'],
      ['issued_charges','money','cost'],['issued_credits','money','period_total'],
      ['pending_project_charges','money','cost'],['pending_cluster_charges','money','cost'],
      ['issued_project_charges','money','cost'],['issued_cluster_charges','money','cost']]
  }),
  manifest({
    id:'posthog',name:'PostHog',category:'developer_tools',docsUrl:'https://posthog.com/docs/api/organizations',
    origin:['https://us.posthog.com','https://eu.posthog.com'],capabilities:['cost','quota','usage'],auth:'api_token',
    risk:'read_only',scopes:['billing:read'],maxRequests:16,
    fields:[{id:'organizationUuid',labelKey:'organizationUuid',kind:'text',required:true},
      {id:'region',labelKey:'region',kind:'text',required:true},apiKey],
    metrics:[['invoice_total','money','cost'],['invoice_amount_due','money','gauge'],['invoice_amount_paid','money','gauge'],
      ['current_period_spend','money','cost'],['current_period_spend_after_discount','money','gauge'],
      ['product_spend','money','gauge'],['product_spend_limit','money','limit'],['product_next_period_spend_limit','money','limit'],
      ['daily_spend','money','cost'],['daily_project_spend','money','cost'],
      ['native_product_usage','count','gauge'],['native_product_usage_limit','count','limit'],...posthogHistoryMetrics]
  }),
  manifest({
    id:'clickhouse_cloud',name:'ClickHouse Cloud',category:'database',
    docsUrl:'https://clickhouse.com/docs/products/cloud/api-reference/billing/get-organization-usage-costs',
    origin:'https://api.clickhouse.cloud',capabilities:['cost','usage','balance'],auth:'basic',risk:'read_only',maxRequests:3,
    scopes:['control-plane:organization:view','control-plane:organization:view-billing'],
    fields:[{id:'organizationId',labelKey:'organizationId',kind:'text',required:true},
      {id:'keyId',labelKey:'keyId',kind:'text',required:true},apiKey],
    metrics:[...clickHouseCloudMetrics]
  }),
  manifest({
    id:'elastic_cloud',name:'Elastic Cloud',category:'data',docsUrl:'https://www.elastic.co/docs/api/cloud-billing/group/endpoint-billing-costs-analysis',
    origin:'https://cloud.elastic.co',capabilities:['cost','usage','balance'],auth:'api_key',risk:'broad',scopes:['Billing admin'],maxRequests:3,
    fields:[{id:'organizationId',labelKey:'organizationId',kind:'text',required:true},apiKey],
    metrics:[['daily_consumption','credits','period_total'],['daily_instance_consumption','credits','period_total'],
      ['daily_sku_consumption','credits','period_total'],['prepaid_balance','credits','balance'],['prepaid_quantity','credits','gauge'],
      ['paid_invoice_total','money','cost']]
  }),
  manifest({
    id:'datadog',name:'Datadog',category:'developer_tools',
    docsUrl:'https://docs.datadoghq.com/api/latest/usage-metering/get-historical-cost-across-your-account/',
    origin:datadogOrigins,capabilities:['cost'],auth:'api_token',risk:'read_only',
    scopes:['billing_read','usage_read'],maxRequests:4,
    fields:[{id:'site',labelKey:'site',kind:'text',required:true},
      {id:'billingCurrency',labelKey:'billingCurrency',kind:'text',required:true},apiKey],
    metrics:[['historical_cost','money','cost'],['historical_org_cost','money','cost'],['historical_product_cost','money','cost'],
      ['estimated_cost','money','cost'],['projected_cost','money','gauge']]
  }),
  manifest({
    id:'cloudflare', name:'Cloudflare', category:'cloud', docsUrl:'https://developers.cloudflare.com/fundamentals/api/get-started/create-token/',
    origin:'https://api.cloudflare.com', capabilities:['usage','cost','quota'], auth:'api_token', risk:'read_only', maxRequests:6,
    scopes:['Account Analytics Read','Billing Read','D1 Metadata Read'],
    fields:[{id:'accountId', kind:'text', labelKey:'accountId', required:true}, apiKey],
    metrics:[
      ['d1_storage','bytes','gauge'],
      ['workers_analytics_requests','requests','period_total'], ['workers_analytics_cpu_ms','ms','period_total'],
      ['workers_analytics_errors','count','period_total'], ['workers_analytics_subrequests','requests','period_total'],
      ['d1_analytics_rows_read','rows','period_total'], ['d1_analytics_rows_written','rows','period_total'],
      ['d1_analytics_read_queries','count','period_total'], ['d1_analytics_write_queries','count','period_total'],
      ['r2_analytics_operations','requests','period_total'],
      ['r2_standard_class_a_analytics','requests','period_total'], ['r2_standard_class_b_analytics','requests','period_total'],
      ['r2_storage_standard_published_metadata_bytes','bytes','gauge'],
      ['r2_storage_standard_published_objects','count','gauge'],
      ['r2_storage_standard_published_payload_bytes','bytes','gauge'],
      ['r2_storage_standard_uploaded_metadata_bytes','bytes','gauge'],
      ['r2_storage_standard_uploaded_objects','count','gauge'],
      ['r2_storage_standard_uploaded_payload_bytes','bytes','gauge'],
      ['r2_storage_infrequent_access_published_metadata_bytes','bytes','gauge'],
      ['r2_storage_infrequent_access_published_objects','count','gauge'],
      ['r2_storage_infrequent_access_published_payload_bytes','bytes','gauge'],
      ['r2_storage_infrequent_access_uploaded_metadata_bytes','bytes','gauge'],
      ['r2_storage_infrequent_access_uploaded_objects','count','gauge'],
      ['r2_storage_infrequent_access_uploaded_payload_bytes','bytes','gauge'],
      ['r2_bandwidth_analytics_upload_bytes','bytes','period_total'],
      ['r2_bandwidth_analytics_download_bytes','bytes','period_total'],
      ['r2_bandwidth_analytics_limit_bytes_per_second','bytes_per_second','gauge'],
      ['kv_analytics_reads','requests','period_total'], ['kv_analytics_writes','requests','period_total'],
      ['kv_analytics_deletes','requests','period_total'], ['kv_analytics_lists','requests','period_total'],
      ['current_period_billed_usage_cost','money','cost'],
      ['workers_billed_usage_cost','money','cost'], ['d1_billed_usage_cost','money','cost'],
      ['r2_billed_usage_cost','money','cost'], ['kv_billed_usage_cost','money','cost'],
      ['workers_ai_billed_usage_cost','money','cost'], ['vectorize_billed_usage_cost','money','cost'],
      ['stream_billed_usage_cost','money','cost'], ['images_billed_usage_cost','money','cost'],
      ['other_billed_usage_cost','money','cost'],
      ['daily_billed_usage_cost','money','cost'],
      ['daily_workers_billed_usage_cost','money','cost'], ['daily_d1_billed_usage_cost','money','cost'],
      ['daily_r2_billed_usage_cost','money','cost'], ['daily_kv_billed_usage_cost','money','cost'],
      ['daily_workers_ai_billed_usage_cost','money','cost'], ['daily_vectorize_billed_usage_cost','money','cost'],
      ['daily_stream_billed_usage_cost','money','cost'], ['daily_images_billed_usage_cost','money','cost'],
      ['daily_other_billed_usage_cost','money','cost'],
      ['workers_standard_metered_requests','requests','period_total'], ['workers_standard_included_requests','requests','limit'],
      ['workers_standard_metered_cpu_ms','ms','period_total'], ['workers_standard_included_cpu_ms','ms','limit'],
      ['r2_standard_metered_class_a','requests','period_total'], ['r2_standard_included_class_a','requests','limit'],
      ['r2_standard_metered_class_b','requests','period_total'], ['r2_standard_included_class_b','requests','limit'],
      ['r2_standard_metered_storage','byte_months','period_total'], ['r2_standard_included_storage','byte_months','limit'],
      ...cloudflareWorkersPaidMeters.filter(({product}) => product !== 'workers').flatMap(meter => [
        [meter.meteredKey,meter.unit,'period_total'], [meter.includedKey,meter.unit,'limit'],
        ['daily_' + meter.meteredKey,meter.unit,'period_total']
      ] as const),
      ...cloudflareDbStorageMeters.flatMap(meter => [
        [meter.meteredKey,meter.unit,'period_total'], ['daily_' + meter.meteredKey,meter.unit,'period_total']
      ] as const)
    ]
  }),
  manifest({
    id:'vercel', name:'Vercel', category:'platform', docsUrl:vercelBillingDocs,
    origin:'https://api.vercel.com', capabilities:['cost'], auth:'api_token', risk:'read_only', scopes:['OrgViewer'],
    fields:[{...vercelOrganizationId,required:false},{...vercelTeamId,required:false},apiKey],
    connections:[
      {id:'api_token',kind:'api_token',recommended:true,fields:[vercelOrganizationId,apiKey],scopes:['OrgViewer'],
        docsUrl:vercelBillingDocs,risk:'read_only'},
      {id:'team',kind:'api_token',recommended:false,fields:[vercelTeamId,apiKey],scopes:['Billing access for the selected team'],
        docsUrl:vercelBillingDocs,risk:'read_only'}
    ],
    metrics:[['daily_billed_cost','money','cost']]
  }),
  manifest({
    id:'sentry', name:'Sentry', category:'developer_tools', docsUrl:'https://docs.sentry.io/api/organizations/retrieve-event-counts-for-an-organization-v2/',
    origin:Object.values(sentryOrigins), capabilities:['usage'],
    auth:'api_token', risk:'read_only', scopes:['org:read'], maxRequests:16,
    fields:[{id:'organization',kind:'text',labelKey:'organization',required:true}, apiKey,
      {id:'apiRegion',kind:'text',labelKey:'apiRegion',required:false}],
    metrics:[['accepted_attachment_bytes','bytes','period_total'],['rate_limited_attachment_bytes','bytes','period_total']]
  }),
  manifest({
    id:'supabase', name:'Supabase', category:'database', docsUrl:'https://supabase.com/docs/reference/api/v1-get-disk-utilization',
    origin:'https://api.supabase.com', capabilities:['usage'], auth:'api_token', risk:'read_only', maxRequests:16, scopes:['projects_read','infra_disk_config_read'],
    metrics:[['filesystem_used_bytes','bytes','gauge'],['filesystem_available_bytes','bytes','gauge'],['filesystem_total_bytes','bytes','gauge']]
  }),
  manifest({
    id:'neon', name:'Neon', category:'database', docsUrl:'https://neon.com/docs/guides/consumption-metrics',
    origin:'https://console.neon.tech', capabilities:['usage'], auth:'api_key', risk:'broad', minIntervalSeconds:900, maxRequests:6,
    fields:[{id:'organizationId',kind:'text',labelKey:'organizationId',required:true}, apiKey],
    metrics:[['public_network_transfer','bytes','period_total'],['private_network_transfer','bytes','period_total'],
      ['functions_egress','bytes','period_total']]
  }),
  manifest({
    id:'github', name:'GitHub', category:'ai', docsUrl:githubOrganizationDocs,
    origin:'https://api.github.com', capabilities:['cost'], auth:'api_token', risk:'read_only', scopes:['Organization administration: read'],
    maxRequests:githubMaxSnapshotRequests,
    fields:[{...githubOrganization,required:false},{...githubUsername,required:false},apiKey],
    connections:[
      {id:'api_token',kind:'api_token',recommended:true,fields:[githubOrganization,apiKey],scopes:['Organization administration: read'],
        docsUrl:githubOrganizationDocs,risk:'read_only'},
      {id:'personal',kind:'api_token',recommended:false,fields:[githubUsername,apiKey],scopes:['Plan: read'],
        docsUrl:githubPersonalSummaryUrl,risk:'read_only'}
    ],
    metrics:[['daily_ai_credit_cost','money','cost']]
  }),
  manifest({
    id:'brevo', name:'Brevo', category:'email', docsUrl:'https://developers.brevo.com/reference/get-account',
    origin:'https://api.brevo.com', capabilities:['usage','balance','quota'], auth:'api_key', risk:'broad', maxRequests:5,
    scopes:['Account and transactional email/SMS statistics'],metrics:brevoMetrics
  }),
  manifest({
    id:'mailgun', name:'Mailgun', category:'email', docsUrl:'https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/custom-message-limit',
    origin:Object.values(mailgunOrigins), capabilities:['usage','quota'], auth:'basic', risk:'broad',
    scopes:['Custom Message Limit: Read','Sub-Accounts: Read','Metrics: POST'],maxRequests:mailgunMaxRequests,
    fields:[apiKey,{id:'australiaApiKey',kind:'secret',labelKey:'australiaApiKey',required:false}],
    metrics:[['monthly_messages_sent','emails','period_total'],['monthly_custom_limit','emails','limit'],
      ['monthly_custom_remaining','emails','gauge'],['subaccount_count','count','gauge']]
  }),
  manifest({
    id:'openai', name:'OpenAI', category:'ai', docsUrl:'https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs',
    origin:'https://api.openai.com', capabilities:['cost'], auth:'api_key', risk:'broad', maxRequests:16,
    metrics:[['daily_cost','money','cost']]
  }),
  manifest({
    id:'anthropic', name:'Anthropic', category:'ai', docsUrl:'https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api',
    origin:'https://api.anthropic.com', capabilities:['cost','usage'], auth:'api_key', risk:'broad', maxRequests:6,
    metrics:[['daily_cost','money','cost'],['daily_requests','requests','period_total']]
  }),
  manifest({
    id:'twilio', name:'Twilio', category:'communication', docsUrl:twilioUsageDocs,
    origin:['https://api.twilio.com','https://billing.twilio.com','https://oauth.twilio.com'],
    capabilities:['balance'], auth:'basic', risk:'broad', maxRequests:6,
    fields:[...twilioLegacyFields,...twilioBillingGroupFields].map(field => ({...field,required:false})),
    connections:[
      {id:'oauth_client_credentials',kind:'oauth_client_credentials',recommended:true,fields:twilioBillingGroupFields,
        docsUrl:twilioUsageDocs,risk:'read_only',scopes:['twilio/billing-insights/usage/read']},
      {id:'basic',kind:'basic',recommended:false,fields:twilioLegacyFields,scopes:[],docsUrl:twilioBalanceDocs,risk:'broad'}
    ],
    metrics:[['account_balance','money','balance']]
  }),
  manifest(sendGridDefinition),
  manifest({
    id:'deepseek', name:'DeepSeek', category:'ai', docsUrl:'https://api-docs.deepseek.com/api/get-user-balance/',
    origin:'https://api.deepseek.com', capabilities:['balance','usage'], auth:'api_key', risk:'broad',
    maxRequests:2+deepseekFilesMaxPages,metrics:deepseekMetrics
  }),
  manifest({
    id:'openrouter', name:'OpenRouter', category:'ai', docsUrl:'https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits',
    origin:'https://openrouter.ai', capabilities:['usage','balance','cost'], auth:'api_key', risk:'broad', scopes:['Organization scope · Read only'],
    metrics:[['credits_purchased','money','counter'], ['credits_used','money','counter'], ['remaining_credits','money','balance']]
  }),
  manifest(resendDefinition),
  manifest({
    id:'upstash', name:'Upstash', category:'database', docsUrl:'https://upstash.com/docs/devops/developer-api/redis/get_database_stats',
    origin:'https://api.upstash.com', capabilities:['usage'], auth:'basic', risk:'read_only', fields:upstashFields, maxRequests:14, scopes:['Read Only'],
    metrics:[['daily_commands','commands','period_total'], ['daily_reads','requests','period_total'], ['daily_writes','requests','period_total'],
      ...upstashProductMetrics,...qstashMetrics,...upstashIndexMetrics]
  }),
  manifest({
    id:'digitalocean', name:'DigitalOcean', category:'cloud', docsUrl:'https://docs.digitalocean.com/platform/billing/reference/api/',
    origin:'https://api.digitalocean.com', capabilities:['cost','balance'], auth:'api_token', risk:'read_only', scopes:['billing:read'],
    maxRequests:digitalOceanBillingRequestBudget,
    metrics:[['account_balance','money','balance'], ['month_to_date_usage','money','cost']]
  }),
  manifest({
    id:'elevenlabs', name:'ElevenLabs', category:'ai', docsUrl:'https://elevenlabs.io/docs/api-reference/user/subscription/get',
    origin:'https://api.elevenlabs.io', capabilities:['usage','quota','cost'], auth:'api_key', risk:'read_only',
    scopes:['user_read','workspace_analytics_full_read (optional)'],
    metrics:[['characters_used','characters','period_total'], ['character_limit','characters','limit']]
  }),
  manifest({
    id:'mailersend', name:'MailerSend', category:'email', docsUrl:'https://developers.mailersend.com/guides/checking-api-quota',
    origin:'https://api.mailersend.com', capabilities:['usage','quota'], auth:'api_token', risk:'broad',maxRequests:6,
    metrics:[['daily_requests_used','requests','gauge'], ['daily_request_limit','requests','limit']]
  }),
  manifest(moonshotDefinition),
  manifest({
    id:'turso', name:'Turso', category:'database', docsUrl:'https://docs.turso.tech/api-reference/databases/usage',
    origin:'https://api.turso.tech', capabilities:['usage'], auth:'api_token', risk:'read_only', scopes:['read','org:read'], maxRequests:10,
    fields:[{id:'organization',kind:'text',labelKey:'organization',required:true},apiKey],
    metrics:[['daily_rows_read','rows','period_total'], ['daily_rows_written','rows','period_total'], ['daily_bytes_synced','bytes','period_total']]
  }),
  manifest({
    id:'cloudinary', name:'Cloudinary', category:'platform', docsUrl:'https://cloudinary.com/documentation/provisioning_api',
    origin:Object.values(cloudinaryOrigins), capabilities:['usage','quota'], auth:'basic', risk:'broad', maxRequests:2,
    fields:[{id:'provisioningAccountId',kind:'text',labelKey:'provisioningAccountId',required:false},
      {id:'cloudName',kind:'text',labelKey:'cloudName',required:false},
      {id:'apiRegion',kind:'text',labelKey:'apiRegion',required:false},
      {id:'keyId',kind:'text',labelKey:'keyId',required:true}, apiKey],
    metrics:[['storage_bytes','bytes','gauge'], ['storage_limit_bytes','bytes','limit'],
      ['bandwidth_bytes','bytes','gauge'], ['bandwidth_limit_bytes','bytes','limit']]
  }),
  manifest({
    id:'postmark', name:'Postmark', category:'email', docsUrl:'https://postmarkapp.com/developer/api/stats-api#get-sent-counts',
    origin:'https://api.postmarkapp.com', capabilities:['usage'], auth:'api_token', risk:'broad', maxRequests:16,
    fields:[{id:'accountToken',kind:'secret',labelKey:'accountToken',required:true}],
    metrics:postmarkMetrics
  }),
  manifest({
    id:'fal', name:'fal.ai', category:'ai', docsUrl:'https://fal.ai/docs/platform-apis/v1/account/billing',
    origin:'https://api.fal.ai', capabilities:['balance'], auth:'api_key', risk:'read_only', scopes:['billing:usage:read'], maxRequests:16,
    fields:[apiKey,...['falReportScope','falModelEndpoints','falServerlessEndpoints'].map(id =>
      ({id,labelKey:id,kind:'text' as const,required:false}))],
    metrics:[['available_credits','money','balance']]
  }),
  manifest({
    id:'hetzner', name:'Hetzner Cloud', category:'cloud', docsUrl:'https://docs.hetzner.cloud/reference/cloud#servers-get-a-server',
    origin:'https://api.hetzner.cloud', capabilities:['usage','quota'], auth:'api_token', risk:'read_only', scopes:['Read'], maxRequests:10,
    metrics:[['outbound_traffic_bytes','bytes','gauge'], ['included_traffic_bytes','bytes','limit'], ...hetznerMetrics]
  }),
  manifest({
    id:'bunny', name:'bunny.net', category:'platform', docsUrl:'https://bunny.net/docs/api-reference/core/statistics/get-statistics',
    origin:'https://api.bunny.net', capabilities:['usage','cost','balance','quota'], auth:'api_key', risk:'broad',maxRequests:10,
    metrics:[['daily_bandwidth_bytes','bytes','period_total'], ['daily_requests_served','requests','period_total']]
  }),
  manifest({
    id:'scaleway', name:'Scaleway', category:'cloud', docsUrl:'https://www.scaleway.com/en/developers/api/billing/consumption',
    origin:'https://api.scaleway.com', capabilities:['cost'], auth:'api_key', risk:'read_only', scopes:['BillingReadOnly'],
    maxRequests:scalewayBillingRequestBudget,
    fields:[{id:'organizationUuid',kind:'text',labelKey:'organizationId',required:true}, apiKey],
    metrics:[['current_month_consumption','money','cost']]
  }),
  manifest({
    id:'railway', name:'Railway', category:'platform', docsUrl:'https://docs.railway.com/integrations/api',
    origin:'https://backboard.railway.com', capabilities:['cost','quota','usage'], auth:'api_token', risk:'broad',maxRequests:railwayMaxSnapshotRequests,
    fields:[{id:'workspaceId',kind:'text',labelKey:'workspaceId',required:true}, apiKey],
    metrics:[['current_period_resource_cost','money','cost'], ['compute_hard_limit','money','limit']]
  }),
  manifest(algoliaDefinition),
  manifest({
    id:'mailjet', name:'Mailjet', category:'email', docsUrl:'https://dev.mailjet.com/docs/email-api/statistics/key-performance-stats',
    origin:['https://api.mailjet.com','https://api.us.mailjet.com'], capabilities:['usage'], auth:'basic', risk:'broad',maxRequests:8,
    fields:[{id:'keyId',kind:'text',labelKey:'keyId',required:true},apiKey,{id:'apiRegion',kind:'text',labelKey:'apiRegion',required:false}],
    metrics:[['lifetime_messages_sent','emails','counter']]
  }),
  manifest({
    id:'grafana', name:'Grafana Cloud', category:'developer_tools', docsUrl:'https://grafana.com/docs/grafana/latest/developer-resources/api-reference/cloud-api/#billed-usage',
    origin:'https://grafana.com', capabilities:['cost'], auth:'api_token', risk:'read_only', scopes:['org-billing-info:read'],
    fields:[{id:'organization',kind:'text',labelKey:'organization',required:true}, apiKey],
    metrics:[['previous_month_logs_charge','money','cost'], ['previous_month_metrics_charge','money','cost']]
  }),
  manifest(betterstackDefinition),
  manifest({
    id:'mistral', name:'Mistral AI', category:'ai', docsUrl:'https://docs.mistral.ai/admin/admin-api/usage-metrics',
    origin:'https://api.mistral.ai', capabilities:['usage','quota'], auth:'api_key', risk:'broad', maxRequests:12,
    connections:[
      {id:'api_key',kind:'api_key',recommended:true,fields:[apiKey],scopes:['Enterprise Admin API for the selected organization'],
        docsUrl:'https://docs.mistral.ai/admin/admin-api/usage-metrics',risk:'broad'},
      {id:'standard',kind:'api_key',recommended:false,fields:[apiKey],scopes:['File and batch lists visible to the key'],
        docsUrl:'https://docs.mistral.ai/admin/identity-access/api-keys',risk:'broad'}
    ],
    metrics:[['current_spend_against_limit','money','gauge'], ['monthly_spend_limit','money','limit'],
      ['standard_visible_files','count','gauge'], ['standard_visible_file_bytes','bytes','gauge'],
      ['standard_visible_batch_jobs','count','gauge'], ['standard_batch_jobs_by_status','count','gauge'],
      ['standard_batch_total_requests','requests','gauge'], ['standard_batch_completed_requests','requests','gauge'],
      ['standard_batch_succeeded_requests','requests','gauge'], ['standard_batch_failed_requests','requests','gauge']]
  }),
  manifest({
    id:'qdrant', name:'Qdrant Cloud', category:'database', docsUrl:'https://qdrant.tech/documentation/cloud-automation/cloud-api/',
    origin:'https://api.cloud.qdrant.io', capabilities:['usage'], auth:'api_key', risk:'read_only', scopes:['read:clusters'],
    maxRequests:11, fields:[{id:'accountUuid',kind:'text',labelKey:'accountUuid',required:true},apiKey],
    metrics:[['cluster_disk_bytes','bytes','gauge'], ['cluster_ram_bytes','bytes','gauge']]
  })
]
validateManifests(providerCatalog)
export function findProvider(id: string): Manifest | undefined {
  return providerCatalog.find(provider => provider.id === id)
}
