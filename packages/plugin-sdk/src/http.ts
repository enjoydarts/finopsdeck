import {telnyxOrigin,telnyxUrl,type TelnyxRead} from './telnyx.ts'
import {dataForSeoOrigin,dataForSeoRequest,type DataForSeoRead} from './dataforseo.ts'
import {bunnyDailyPath,bunnyInventoryPath,bunnyUrl} from './bunny.ts'
import {mailjetUrl} from './mailjet.ts'
import {plivoCursor,plivoDayPages,plivoOrigin,plivoUrl,type PlivoRead} from './plivo.ts'
import {hanzoOrigin,hanzoInvoicePages,hanzoInvoiceSize,hanzoRoutes,hanzoUrl} from './hanzo.ts'
import {circleciInsightsPath,circleciOrganizationPath} from './circleci.ts'
import {civoOrigin,civoUrl} from './civo.ts'
import {mailgunOrigins,mailgunPaths,mailgunReportGroups,mailgunReportRequest} from './mailgun.ts'
import {mailersendOrigin,mailersendUrl,type MailersendRead} from './mailersend.ts'
import {birdOrigins,birdRequest,birdManual,type BirdAuth} from './bird.ts'
import {nanoOrigins,nanoRequest,nanoCredential} from './nanogpt.ts'
import {hetznerId,hetznerLinks,hetznerUrl} from './hetzner.ts'
import {sentryInventoryPath,sentryNext,sentryOrigins,sentryUrl} from './sentry.ts'
import {supabaseProjectRef,supabaseReadPath} from './supabase.ts'
import { createOciUsageReader, ociUsagePath, validateOciCredentials } from './oci-usage.ts'
import { datadogSites } from './datadog-sites.ts'
import {falRoutes,falPageBudget,falReportUrl,falCursor} from './fal.ts'
import {twilioReader,validateTwilioCredentials} from './twilio.ts'
import {elevenlabsPaths,elevenlabsUsageRequest} from './elevenlabs.ts'
import {tursoAccountPaths,tursoDatabasePath,tursoInventoryPath} from './turso.ts'
import {gandiDomainsPath,gandiInfoPath,gandiOrganizationsPath,readGandi} from './gandi.ts'
import {gitlabHttp,type GitlabRead} from './gitlab.ts'
import {hostingerOrigin,hostingerUrl,type HostingerRead} from './hostinger.ts'
import {aircloudRoutes,aircloudPageBudgets,aircloudPageSize} from './aircloud.ts'
import {cloudinaryAdminPath,cloudinaryBillingPath,cloudinaryPreviousYearPath,cloudinaryOrigins} from './cloudinary.ts'
import {brightDataCostViews,brightDataExport} from './brightdata-usage.ts'
import {isRailwayProjectCursor,railwayOperations} from './railway-usage.ts'
import {mistralUsageQuery,mistralMaxPages,mistralPageSize} from './mistral-usage.ts'
import { awsAccountPlanRequest, awsCostExplorerRequest, awsFreeTierError } from './aws-freetier.ts'
import { awsCostExplorerEndpoint, type AwsCostExplorerInput } from './aws-cost-explorer.ts'
import { ProviderError, type Manifest, type ProviderContext } from './types.ts'
import {emailRead,emailReadOrigins,isEmailProvider} from './email-reads.ts'
import {aiAccountOrigins,aiAccountRead,isAiAccountProvider,validateMoonshotCredentials,type MoonshotRead} from './ai-account-reads.ts'
import {auditedSaasOrigin,auditedSaasRead,sumoOAuthCredential,type SegmentRead} from './saas-report-reads.ts'
import {communicationReportRead,isCommunicationReport,isCommunicationReportAuth} from './communication-report-reads.ts'
import {aimlapiLedgerMaxPages,aimlapiNextLedgerCursor,aimlapiRead,isAimlapiRead} from './aimlapi-reads.ts'
import {isRegistrarReport,registrarReportRead} from './registrar-report-reads.ts'
import {documentReportRead,isDocumentReport,isDocumentReportAuth} from './document-report-reads.ts'
import {isOperationsReport,isOperationsReportAuth,operationsReportRead,type OperationsReportAuth} from './operations-report-reads.ts'
import {isWorkspaceReport,isWorkspaceReportAuth,workspaceReportRead,type WorkspaceReportAuth} from './workspace-report-reads.ts'
import {accountReportRead,isAccountReport,isAccountReportAuth,tavilyOrganizationName,type AccountReportAuth} from './account-report-reads.ts'
import {isScrapingUsage,isScrapingUsageAuth,scrapingUsageRead,type ScrapingUsageAuth} from './scraping-usage-reads.ts'
import {isSearchReport,isSearchReportAuth,searchReportRead,SerpexRateLimitError,type SearchReportAuth} from './search-report-reads.ts'
import {validateAlgoliaCredentials} from './algolia-reads.ts'
import {isOpenAIReport,openaiReportError} from './openai-report-errors.ts'
import { previousEstDay, previousPacificDay, previousUtcDay, previousUtcMonth } from './time.ts'
import { currency, instant, object, parseLosslessJson, validateManifests } from './validation.ts'

export interface Endpoint {
  readonly segmentRead?:SegmentRead
  readonly algoliaIndex?:true
  readonly sendGridDate?:string
  readonly sendGridOffset?:number
  readonly sendGridSubusers?:readonly string[]
  readonly sendGridSubuser?:string
  readonly mailtrapDate?:string
  readonly bulkSmsDate?:string
  readonly bulkSmsBeforeId?:string
  readonly aimlapiDate?:string
  readonly aimlapiScope?:'primary'|'management'
  readonly aimlapiKeyPrefix?:string
  readonly aimlapiLedger?:'model-charges'|'movements'
  readonly nameSiloDate?:string
  readonly nameSiloOrderId?:string
  readonly nameSiloPage?:number
  readonly dynadotDate?:string
  readonly dynadotPage?:number
  readonly cloudConvertPage?:number
  readonly convertapiDate?:string
  readonly browserStackPage?:number
  readonly sauceDate?:string
  readonly sauceOrganization?:string
  readonly sauceSource?:'vdc'|'rdc'
  readonly pagerdutyDate?:string
  readonly bannerbearPage?:number
  readonly pdfshiftDate?:string
  readonly pdfshiftCursor?:string
  readonly bitlyDate?:string
  readonly bitlyOrganization?:string
  readonly bitlyGroup?:string
  readonly getblockOffset?:number
  readonly getblockCursor?:string
  readonly getblockWebhook?:string
  readonly tavilyDate?:string
  readonly scraperApiProject?:string
  readonly searchApiDate?:string
  readonly serpexDays?:1|7|30
  readonly firecrawlRead?:'daily'|'daily_endpoint'
  readonly firecrawlCursor?:string
  readonly moonshotRead?:MoonshotRead
  readonly resendRead?:'account'|'domain'
  readonly dataForSeoRead?:DataForSeoRead
  readonly telnyxRead?:TelnyxRead
  readonly mailersendRead?:MailersendRead
  readonly gitlabRead?:GitlabRead
  readonly hostingerRead?:HostingerRead
  readonly plivoRead?:PlivoRead
  readonly mistralUsage?: 'total' | 'detail'
  readonly ociGrouping?: 'currency'
  readonly path: string
  readonly origin?: string
  readonly history?: 'day' | 'month'
  readonly json?: (asOf: string) => Readonly<Record<string,unknown>>
  readonly emptyPost?: true
  readonly awsOperation?: 'GetFreeTierUsage'
  readonly awsNextToken?: string
  readonly pageParameter?: 'page' | 'pageNo' | 'pageNum' | 'cursor' | 'cursor_only' | 'offset' | 'betterstack_dimension'
  readonly responseFormat?: 'jsonl' | 'aws-json'
  readonly auth: 'oci-usage' | 'atlas-billing' | 'aivenv1' | 'clickhouse-cloud' | 'datadog' | 'elastic-api-key' | 'aws-freetier' | 'bearer' | 'basic' | 'xi-api-key' | 'anthropic' | 'anthropic-legacy' | 'twilio' | 'github' | 'brevo' | 'mailgun' | 'cloudinary' | 'postmark' | 'postmark-account' | 'key' | 'accesskey' | 'x-auth-token' | 'algolia' | 'mailjet' | 'x-api-key' | 'qdrant' | 'x-lsw-auth' | OperationsReportAuth | WorkspaceReportAuth | AccountReportAuth | ScrapingUsageAuth | SearchReportAuth | 'mailtrap-report-read' | 'sendgrid-report-read' | 'bulksms-report-read' | 'aimlapi-report-read' | 'namesilo-report-read' | 'dynadot-report-read' | 'cloudconvert-report-read' | 'convertapi-report-read' | 'pdfco-report-read' | 'bird' | 'hyperstack' | 'wasabi-stats' | 'account-query-key' | 'fastly' | 'heroku' | 'sumo-oauth'
  readonly window?: 'previous_utc_day_unix' | 'previous_utc_day_iso' | 'previous_utc_day_from_to' | 'previous_pacific_day_from_to' | 'previous_utc_day_parts' | 'previous_utc_day_start_end' | 'previous_est_day_dates' | 'previous_utc_day_inclusive' | 'current_utc_billing_month' | 'previous_utc_day_start_end_date' | 'previous_utc_month_parts' | 'previous_utc_day_dates_from_to' | 'recent_utc_hour_since_until'
    | 'previous_utc_day_date' | 'previous_utc_day_twilio' | 'previous_utc_day_sendgrid' | 'previous_utc_month_start_end_time'
    | 'previous_utc_day_mailersend' | 'previous_utc_day_mailjet' | 'previous_utc_day_brevo'
    | 'previous_utc_day_inclusive_dates_from_to' | 'previous_utc_month_path' | 'current_utc_month_path'
    | 'previous_utc_month_invoice_dates' | 'previous_day_usage_month' | 'previous_utc_day_start_end_time_camel'
    | 'previous_day_unit_reference' | 'previous_utc_day_from_to_boundary_dates' | 'previous_utc_day_start_end_snake_dates'
    | 'previous_utc_day_padded_start_end_dates' | 'previous_utc_day_venice_history'
    | 'previous_month_billing_dates' | 'previous_utc_day_start_end_time_unix_camel' | 'previous_utc_day_from_underscore_to'
    | 'previous_utc_month_novita_bill' | 'previous_utc_month_novita_transactions'
  readonly graphql?: {
    readonly query: string
    readonly operationName: string
    readonly variables: readonly ('workspaceId' | 'accountId' | 'dayFrom' | 'dayTo' | 'timeFrom' | 'timeTo')[]
  }
}
export const maxResponseBytes = 256 * 1024
export const timeoutMs = 8_000
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const clickHouseOrigin = 'https://api.clickhouse.cloud'
const elasticCloudOrigin = 'https://cloud.elastic.co'
const mistralOrigin = 'https://api.mistral.ai'
function mistralInventoryPath(path: string) {
  return path === '/v1/files' || path === '/v1/batch/jobs'
}
const siteScoped = new Set(['segment','sumologic','saucelabs','pagerduty'])
export function validateCredentials(manifest: Manifest, credentials: Record<string, string>): void {
  if (credentials === null || typeof credentials !== 'object' || Array.isArray(credentials)) throw new ProviderError('invalid_credentials')
  if (manifest.id==='searchapi'&&credentials.zeroRetention!==undefined&&credentials.zeroRetention!=='true')
    throw new ProviderError('invalid_credentials')
  const allowed = new Set(manifest.fields.map(f => f.id))
  if (manifest.id === 'mistral' && Object.hasOwn(credentials,'mistralScope')) {
    if (credentials.mistralScope !== 'standard') throw new ProviderError('invalid_credentials')
    allowed.add('mistralScope')
  }
  // Preserve resource-scoped credentials from connections saved before inventory discovery.
  if (manifest.id === 'sentry') allowed.add('projectId')
  // Older Heroku connections stored an invoice currency before USD was established from the billing documentation.
  if (manifest.id === 'heroku' || manifest.id === 'namesilo') allowed.add('billingCurrency')
  if (manifest.id === 'hetzner') allowed.add('serverId')
  if (Object.keys(credentials).some(key => !allowed.has(key))) throw new ProviderError('invalid_credentials')
  for (const f of manifest.fields) {
    const v = credentials[f.id]
    if (!f.required && v === undefined) continue
    if (manifest.id === 'oci' && f.id === 'privateKey') continue
    if (manifest.id==='tavily'&&f.id==='organizationName'){
      if(typeof v!=='string'||!tavilyOrganizationName(v))throw new ProviderError('invalid_credentials')
      continue
    }
    if (typeof v !== 'string' || !v.trim() || v.length > 4096 || /[^\x20-\x7e]/.test(v) || v !== v.trim()) throw new ProviderError('invalid_credentials')
  }
  if (manifest.id === 'oci') validateOciCredentials(credentials)
  if (manifest.id === 'bird') birdManual(credentials.apiKey!)
  if (manifest.id === 'compute_network' && credentials.apiKey?.startsWith('cwt_')) throw new ProviderError('invalid_credentials')
  if (manifest.id === 'nanogpt') nanoCredential(credentials.apiKey!)
  if (manifest.id === 'moonshot') validateMoonshotCredentials(credentials)
  if (manifest.id === 'algolia') validateAlgoliaCredentials(credentials)
  if (manifest.id === 'mailjet' && !['eu','us'].includes(credentials.apiRegion ?? 'eu')) throw new ProviderError('invalid_credentials')
  if(manifest.id==='hetzner'&&credentials.serverId!==undefined&&!hetznerId(credentials.serverId))throw new ProviderError('invalid_credentials')
  if (manifest.id === 'twilio') validateTwilioCredentials(credentials)
  if (manifest.id === 'mongodb_atlas' && (!/^[a-f\d]{24}$/.test(credentials.organizationId ?? '') ||
    !/^[a-zA-Z0-9_-]+$/.test(credentials.clientId ?? '') || !/^[a-zA-Z0-9_-]+$/.test(credentials.clientSecret ?? ''))) {
    throw new ProviderError('invalid_credentials')
  }
  if (manifest.id === 'supabase' && credentials.projectId !== undefined && !supabaseProjectRef.test(credentials.projectId)) throw new ProviderError('invalid_credentials')
  if (manifest.id === 'posthog' && credentials.region !== 'us' && credentials.region !== 'eu') throw new ProviderError('invalid_credentials')
  if (manifest.id === 'clickhouse_cloud' && !uuid.test(credentials.organizationId ?? '')) throw new ProviderError('invalid_credentials')
  if (manifest.id === 'datadog' && !datadogSites.some(site => site === credentials.site)) throw new ProviderError('invalid_credentials')
  const billingCurrency = manifest.id==='namesilo' ? credentials.orderCurrency : credentials.billingCurrency
  if (billingCurrency !== undefined) {
    try { currency(billingCurrency) }
    catch { throw new ProviderError('invalid_credentials') }
  }
  if (siteScoped.has(manifest.id) && !manifest.allowedOrigins.includes('https://' + credentials.site)) throw new ProviderError('invalid_credentials')
  if (manifest.id === 'circleci' && !['gh','bb','circleci','github','bitbucket'].includes(credentials.vcs ?? '')) {
    throw new ProviderError('invalid_credentials')
  }
  if (manifest.id === 'plivo' && !/^MA[A-Za-z0-9]{8,126}$/.test(credentials.authId ?? '')) throw new ProviderError('invalid_credentials')
  if (manifest.id === 'dnsimple' && !/^[1-9]\d{0,18}$/.test(credentials.organizationId ?? '')) throw new ProviderError('invalid_credentials')
  if (manifest.id==='saucelabs' && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(credentials.keyId??'')) {
    throw new ProviderError('invalid_credentials')
  }
  for (const id of [credentials.organization, credentials.organizationId, credentials.projectId, credentials.cloudName,
    manifest.id==='saucelabs'?undefined:credentials.keyId, credentials.authId]) {
    if (id !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new ProviderError('invalid_credentials')
  }
  if (manifest.id === 'sentry' && credentials.projectId !== undefined && (typeof credentials.projectId !== 'string' || !/^[1-9]\d{0,19}$/.test(credentials.projectId))) throw new ProviderError('invalid_credentials')
  if (manifest.id === 'sentry' && credentials.apiRegion!==undefined && !['us','de'].includes(credentials.apiRegion)) throw new ProviderError('invalid_credentials')
  if (manifest.id === 'cloudinary' && (Boolean(credentials.provisioningAccountId) === Boolean(credentials.cloudName) ||
    (credentials.apiRegion !== undefined && (!Object.hasOwn(cloudinaryOrigins,credentials.apiRegion) || credentials.provisioningAccountId !== undefined)) ||
    (credentials.provisioningAccountId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(credentials.provisioningAccountId)))) {
    throw new ProviderError('invalid_credentials')
  }
  if (credentials.accountId && !(manifest.id === 'mailtrap' ? /^[1-9]\d{0,18}$/ : /^[a-f\d]{32}$/i).test(credentials.accountId)) {
    throw new ProviderError('invalid_credentials')
  }
  if (credentials.accountSid && !/^AC[a-f\d]{32}$/i.test(credentials.accountSid)) throw new ProviderError('invalid_credentials')
  if (credentials.email && (!/^[^\s@:]+@[^\s@:]+$/.test(credentials.email) || credentials.email.length > 254)) throw new ProviderError('invalid_credentials')
  if (credentials.databaseId && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(credentials.databaseId)) throw new ProviderError('invalid_credentials')
  if (credentials.serverId !== undefined && (typeof credentials.serverId !== 'string' || !/^[1-9]\d{0,18}$/.test(credentials.serverId))) throw new ProviderError('invalid_credentials')
  if (credentials.organizationUuid && !uuid.test(credentials.organizationUuid)) throw new ProviderError('invalid_credentials')
  if (credentials.workspaceId && !uuid.test(credentials.workspaceId)) throw new ProviderError('invalid_credentials')
  for (const id of [credentials.accountUuid, credentials.clusterId, credentials.billingAccountUuid]) {
    if (id !== undefined && !uuid.test(id)) throw new ProviderError('invalid_credentials')
  }
  if (credentials.applicationId && !/^[a-zA-Z0-9]{1,64}$/.test(credentials.applicationId)) throw new ProviderError('invalid_credentials')
}

const atlasOrigin = 'https://cloud.mongodb.com'
export const atlasPendingInvoicePath = '/api/atlas/v2/orgs/{organizationId}/invoices/pending'

/** A token is reused only within this collection's bounded set of organization invoice reads. */
export function createMongoAtlasBillingReader(manifest: Manifest, credentials: Record<string,string>, fetcher: typeof fetch,
  deadline = timeoutMs) {
  validateCredentials(manifest,credentials)
  if (manifest.id !== 'mongodb_atlas' || !manifest.allowedOrigins.includes(atlasOrigin)) throw new ProviderError('invalid_manifest')
  const path = '/api/atlas/v2/orgs/' + credentials.organizationId + '/invoices'
  let remaining = manifest.jobs[0]!.maxRequests
  let token: Promise<string> | undefined

  async function read(path: string, init: RequestInit) {
    if (remaining-- <= 0) throw new ProviderError('upstream_error')
    return (await fetchProviderJson(new URL(path,atlasOrigin),() => init,fetcher,deadline,'atlas-billing')).payload
  }
  async function exchange() {
    const data = object(await read('/api/oauth/token',{
      method:'POST',body:'grant_type=client_credentials',headers:{accept:'application/json',
        'content-type':'application/x-www-form-urlencoded',authorization:'Basic ' + btoa(credentials.clientId + ':' + credentials.clientSecret)}
    }))
    if (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer' || typeof data.access_token !== 'string' ||
      !/^[a-zA-Z0-9._~+/-]{1,4096}={0,2}$/.test(data.access_token)) throw new ProviderError('invalid_response')
    return data.access_token
  }
  async function get(suffix: string) {
    const bearer = await (token ??= exchange())
    return read(path + suffix,{method:'GET',headers:{authorization:'Bearer ' + bearer,accept:'application/vnd.atlas.2025-03-12+json'}})
  }
  function checkedDate(date: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ProviderError('invalid_timestamp')
    return instant(date + 'T00:00:00Z',true).slice(0,10)
  }
  return {
    pending: () => get('/pending'),
    issued(fromDate: string, toDate: string, pageNum = 1) {
      if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > 3) throw new ProviderError('invalid_response')
      const from = checkedDate(fromDate)
      const to = checkedDate(toDate)
      if (from > to) throw new ProviderError('invalid_timestamp')
      return get('?' + new URLSearchParams({fromDate:from,toDate:to,pageNum:String(pageNum),itemsPerPage:'20',viewLinkedInvoices:'false'}))
    },
    invoice(invoiceId: string) {
      if (!/^[a-f\d]{24}$/.test(invoiceId)) throw new ProviderError('invalid_response')
      return get('/' + invoiceId)
    }
  }
}

function retryTimestamp(response: Response, reset?: 'relative' | 'unix' | 'digitalocean' | 'fastly' | 'sentry') {
  const now = Date.now();
  const value = response.headers.get('retry-after')?.trim();
  let retryAt = !value ? undefined : /^\d+$/.test(value) ? now + Number(value) * 1_000 : Date.parse(value);
  if (!Number.isSafeInteger(retryAt) && reset) {
    const resetHeader = reset === 'sentry' ? 'x-sentry-rate-limit-reset' : reset === 'fastly' ? 'fastly-ratelimit-reset' :
      reset === 'digitalocean' ? 'ratelimit-reset' : 'x-ratelimit-reset';
    const seconds = response.headers.get(resetHeader)?.trim();
    if (seconds && /^\d+$/.test(seconds)) retryAt = (reset === 'relative' ? now : 0) + Number(seconds) * 1_000;
  }
  return Number.isSafeInteger(retryAt) ? retryAt : undefined;
}

export function rateLimitError(response: Response, reset?: 'relative' | 'unix' | 'digitalocean') {
  return new ProviderError('rate_limited',retryTimestamp(response,reset))
}

/** GitHub can report primary and secondary rate limits as either 403 or 429. */
export async function githubRateLimitError(response: Response, signal: AbortSignal): Promise<ProviderError | undefined> {
  const {status,headers} = response
  if (status !== 403 && status !== 429) return
  const exhausted = headers.get('x-ratelimit-remaining') === '0'
  if (status !== 429 && !exhausted && !headers.has('retry-after')) {
    const body = await readJson(response,signal,undefined,{readErrorBody:true}).then(object).catch(() => undefined)
    if (typeof body?.message !== 'string' || !/secondary rate limit/i.test(body.message)) return
  }
  const retryAt = retryTimestamp(response,exhausted ? 'unix' : undefined) ?? Date.now() + 60_000
  return new ProviderError('rate_limited',retryAt,status)
}

function awsResponseError(response: Response, type: unknown, format: ResponseFormat) {
  if (format === 'aws-cost-explorer') {
    type = typeof type === 'string' ? type.split(':',1)[0]?.split('#').at(-1) : undefined
    if (type === 'LimitExceededException') return rateLimitError(response)
    if (type === 'InvalidNextTokenException' || type === 'RequestChangedException') return new ProviderError('unsupported_cursor')
  }
  const error = awsFreeTierError(type)
  return error.code === 'rate_limited' ? rateLimitError(response) : error
}

type ResponseFormat = Endpoint['responseFormat'] | 'csv' | 'aws-cost-explorer'
async function readJson(response: Response, signal: AbortSignal, format: ResponseFormat,
  options: {readErrorBody?:boolean;rejectDuplicateKeys?:boolean;maxBytes?:number;verifyLength?:boolean} = {}): Promise<unknown> {
  const aws = format === 'aws-json' || format === 'aws-cost-explorer'
  if (aws && response.status === 400) {
    const type = response.headers.get('x-amzn-errortype')
    if (type) throw awsResponseError(response,type,format)
  } else if (!response.ok && !options.readErrorBody) {
    if (response.status === 401 || response.status === 403) throw new ProviderError('unauthorized',undefined,response.status)
    throw new ProviderError('upstream_error',undefined,response.status)
  }
  const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  const isExpectedMedia = format === 'csv' ? media === 'text/csv' :
    format === 'aws-cost-explorer' ? media === 'application/x-amz-json-1.1' :
    format === 'aws-json' ? media === 'application/x-amz-json-1.0' : format === 'jsonl' ? media === 'application/jsonl' : media === 'application/json' || media?.endsWith('+json')
  if (!isExpectedMedia || (!response.body && format !== 'jsonl')) throw new ProviderError('invalid_response')
  const declaredLength = response.headers.get('content-length')
  const encoding = response.headers.get('content-encoding')?.toLowerCase()
  // Fetch decodes compressed bodies. Only identity lengths are comparable to the bytes we read.
  const verifyLength = (format === 'jsonl' || options.verifyLength) && declaredLength !== null && (!encoding || encoding === 'identity')
  if (verifyLength && !/^\d+$/.test(declaredLength)) throw new ProviderError('invalid_response')
  const maxBytes=options.maxBytes??maxResponseBytes
  if (Number(declaredLength) > maxBytes) throw new ProviderError('response_too_large')
  if (!response.body) {
    if (verifyLength && Number(declaredLength) !== 0) throw new ProviderError('invalid_response')
    return {rows:[]}
  }
  const reader = response.body.getReader()
  const cancelRead = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancelRead, {once:true})
  if (signal.aborted) cancelRead()
  const decoder = new TextDecoder('utf-8', {fatal:true})
  let length = 0
  let body = ''
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      length += part.value.byteLength
      if (length > maxBytes) throw new ProviderError('response_too_large')
      body += decoder.decode(part.value, {stream:true})
    }
    if (verifyLength && length !== Number(declaredLength)) throw new ProviderError('invalid_response')
    body += decoder.decode()
    if (format === 'csv') return {csv:body}
    if (format === 'jsonl') {
      // Expose report rows only after the entire bounded stream has arrived and parsed.
      const content = body.trimEnd()
      const lines = content ? content.split(/\r?\n/) : []
      return {rows:lines.map(line => object(parseLosslessJson(line,options)))}
    }
    const parsed = parseLosslessJson(body,options)
    if (aws && !response.ok) {
      const error = object(parsed)
      throw awsResponseError(response,error.__type ?? (format === 'aws-cost-explorer' ? error.code : undefined),format)
    }
    return parsed
  } catch (error) {
    if (error instanceof ProviderError) throw error
    throw new ProviderError('invalid_response')
  } finally {
    signal.removeEventListener('abort', cancelRead)
    reader.releaseLock()
  }
}

async function fetchProviderJson(requestUrl: URL, request: () => RequestInit | Promise<RequestInit>,
  fetcher: typeof fetch, deadline: number, auth: Endpoint['auth'] | 'aws-cost-explorer' | 'cloudflare-zone-billing' | 'neon-evidence', format?: ResponseFormat,
  externalSignal?: AbortSignal) {
  if (externalSignal?.aborted) throw new ProviderError('timeout')
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: () => void
  let response: Response | undefined
  const timeout = new Promise<never>((_, reject) => {
    abort = () => {
      controller.abort()
      reject(new ProviderError('timeout'))
    }
    timer = setTimeout(abort, deadline)
    externalSignal?.addEventListener('abort',abort,{once:true})
  })
  try {
    return await Promise.race([timeout, (async () => {
      const init = await request()
      if (controller.signal.aborted) throw new ProviderError('timeout')
      response = await fetcher(requestUrl, {...init, redirect:'manual', signal:controller.signal, cache:'no-store', credentials:'omit'})
      const responseHeaders=response.headers
      if (auth === 'cloudflare-zone-billing' || auth === 'neon-evidence') {
        const {status} = response
        if (response.redirected || ((response.ok || status === 404) &&
          ((response.ok && status !== 200) || ['content-range','link','x-next-page','x-next-cursor','x-has-more',
            'x-total-count','x-total-pages','x-pagination'].some(name => responseHeaders.has(name))))) {
          throw new ProviderError('invalid_response')
        }
        if (status === 429) throw new ProviderError('rate_limited',retryTimestamp(response),429)
        if (status === 503) throw new ProviderError('upstream_error',retryTimestamp(response),503)
        if (auth === 'cloudflare-zone-billing' && status === 404 && requestUrl.pathname.startsWith('/client/v4/accounts/')) {
          return {payload:null,headers:responseHeaders,status}
        }
        const payload = await readJson(response,controller.signal,undefined,{
          rejectDuplicateKeys:true,verifyLength:auth === 'neon-evidence',readErrorBody:auth === 'cloudflare-zone-billing' && status === 404 && requestUrl.pathname.endsWith('/subscription')
        })
        return {payload,headers:responseHeaders,status}
      }
      if (auth === 'aws-cost-explorer') {
        if (response.ok && (response.status !== 200 ||
          ['content-range','link','x-next-page','x-next-cursor'].some(name => responseHeaders.has(name)))) {
          throw new ProviderError('invalid_response')
        }
        if (response.status === 429) throw rateLimitError(response)
        if (response.status === 408) throw new ProviderError('timeout')
        const payload = await readJson(response,controller.signal,'aws-cost-explorer',{rejectDuplicateKeys:true})
        return {payload,headers:responseHeaders,status:response.status}
      }
      const githubRepositoryUsage = auth === 'github' && requestUrl.origin === 'https://api.github.com' &&
        /^\/organizations\/[A-Za-z0-9-]+\/settings\/billing\/usage$/.test(requestUrl.pathname)
      const cloudflareBillingEvidence = auth === 'bearer' && requestUrl.origin === 'https://api.cloudflare.com' &&
        /^\/client\/v4\/accounts\/[a-f\d]{32}\/(?:subscriptions(?:\/[a-z\d][a-z\d_-]{0,31})?|billing\/(?:unpaid-invoice|history|credits))$/i.test(requestUrl.pathname)
      const cloudflareBillableUsage = auth === 'bearer' && requestUrl.origin === 'https://api.cloudflare.com' &&
        /^\/client\/v4\/accounts\/[a-f\d]{32}\/billable-usage(?:\/info)?$/i.test(requestUrl.pathname)
      const cloudflareAccountMetrics = auth === 'bearer' && requestUrl.origin === 'https://api.cloudflare.com' &&
        (requestUrl.pathname === '/client/v4/graphql' || /^\/client\/v4\/accounts\/[a-f\d]{32}\/r2\/metrics$/i.test(requestUrl.pathname))
      const cloudflareRegistrar = auth === 'bearer' && requestUrl.origin === 'https://api.cloudflare.com' &&
        /^\/client\/v4\/accounts\/[A-Fa-f\d]{32}\/registrar\/registrations$/.test(requestUrl.pathname)
      const upstashProductStats = auth === 'basic' && requestUrl.origin === 'https://api.upstash.com' &&
        (['/v2/vector/index/stats','/v2/search/stats','/v2/qstash/users','/v2/vector/index','/v2/search'].includes(requestUrl.pathname) ||
          /^\/v2\/(?:qstash\/stats\/[a-f\d-]{36}|(?:vector\/index|search)\/[a-f\d-]{36}(?:\/stats)?)$/i.test(requestUrl.pathname))
      const auditedAccountReport=isSearchReportAuth(auth)||isScrapingUsageAuth(auth)||isAccountReportAuth(auth)||isWorkspaceReportAuth(auth)||isOperationsReportAuth(auth)||isDocumentReportAuth(auth)||isCommunicationReportAuth(auth)||['aimlapi-report-read','namesilo-report-read','dynadot-report-read'].includes(auth)
      if (cloudflareBillableUsage && response.redirected) throw new ProviderError('invalid_response')
      if ((auditedAccountReport || githubRepositoryUsage || upstashProductStats || cloudflareBillingEvidence || cloudflareBillableUsage || cloudflareAccountMetrics || cloudflareRegistrar)&&response.ok&&(response.status!==200||
        ['content-range','link','x-next-page','x-next-cursor','x-has-more','x-total-count','x-total-pages','x-pagination']
          .some(name=>responseHeaders.has(name))))throw new ProviderError('invalid_response')
      const saasReport=auditedSaasOrigin(requestUrl)
      if (saasReport&&response.ok&&(response.status!==200||['content-range','x-next-page','x-next-cursor','x-has-more'].some(name=>responseHeaders.has(name))||
        /(?:^|;)\s*rel\s*=\s*["']?next\b/i.test(responseHeaders.get('link')??''))) throw new ProviderError('invalid_response')
      const aiAccount=Object.values(aiAccountOrigins).some(origins=>(origins as readonly string[]).includes(requestUrl.origin))
      if(aiAccount&&response.ok&&(response.status!==200||['link','content-range','x-next-page','x-next-cursor','x-has-more']
        .some(header=>responseHeaders.has(header))))throw new ProviderError('invalid_response')
      const email=Object.values(emailReadOrigins).some(origin=>origin===requestUrl.origin)
      if(email&&response.ok&&(response.status!==200||['link','content-range','x-next-page','x-next-cursor','x-has-more']
        .some(header=>responseHeaders.has(header))))throw new ProviderError('invalid_response')
      if(requestUrl.origin===emailReadOrigins.postmark){
        const providerCode=responseHeaders.get('x-pm-apierrorcode')
        if(response.ok&&providerCode!==null&&providerCode!=='0')throw new ProviderError('invalid_response')
        if(response.status===422&&providerCode==='614')throw new ProviderError('unauthorized',undefined,422)
      }
      const dataForSeo=requestUrl.origin===dataForSeoOrigin
      if(dataForSeo&&response.ok&&(response.status!==200||['content-range','link','x-next-page','x-next-cursor']
        .some(header=>responseHeaders.has(header))))throw new ProviderError('invalid_response')
      const nano=nanoOrigins.some(origin=>origin===requestUrl.origin)
      if(nano&&response.status===503)throw new ProviderError('upstream_error',retryTimestamp(response),503)
      if(nano&&response.ok&&(response.status!==200||['link','content-range','x-next-page','x-next-cursor','x-total-count','x-total-pages','x-pagination','x-has-more'].some(h=>responseHeaders.has(h))))throw new ProviderError('invalid_response')
      const telnyx=requestUrl.origin===telnyxOrigin
      if (telnyx && response.ok && (response.status!==200 || ['content-range','link','x-next-page','x-next-cursor'].some(header=>
        responseHeaders.has(header)))) throw new ProviderError('invalid_response')
      const bunny = requestUrl.origin === 'https://api.bunny.net'
      const bird=birdOrigins.some(origin=>origin===requestUrl.origin)
      if(bird&&response.ok&&(response.status!==200||['link','content-range','x-next-page','x-pagination','x-next-cursor','x-total-pages','x-total-count','x-has-more'].some(h=>responseHeaders.has(h))||
        responseHeaders.has('x-bird-region')&&requestUrl.hostname.split('.')[0]!==responseHeaders.get('x-bird-region')))throw new ProviderError('invalid_response')
      const mailersend=requestUrl.origin===mailersendOrigin
      if(mailersend&&response.ok&&(response.status!==200||['link','content-range','x-next-page','x-next-cursor','x-total-count','x-total-pages','x-pagination','x-has-more'].some(h=>responseHeaders.has(h))))throw new ProviderError('invalid_response')
      const civo = requestUrl.origin === civoOrigin
      if(civo && response.ok && (response.status!==200 || response.headers.has('content-range') ||
        ['x-next-page','x-next-cursor','x-continuation-token'].some(name=>responseHeaders.get(name)?.trim())))throw new ProviderError('invalid_response')
      const hetzner=requestUrl.origin==='https://api.hetzner.cloud'
      if(hetzner && response.ok && (response.status!==200 || response.headers.has('content-range')))throw new ProviderError('invalid_response')
      const circleci=requestUrl.origin==='https://circleci.com'
      if(circleci && response.ok && (response.status!==200 || response.headers.has('content-range')))throw new ProviderError('invalid_response')
      const sentry=Object.values(sentryOrigins).some(origin=>origin===requestUrl.origin)
      if(sentry && response.ok && (response.status!==200 || response.headers.has('content-range') ||
        requestUrl.pathname.endsWith('/stats_v2/') && response.headers.has('link'))) throw new ProviderError('invalid_response')
      if (bunny && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      const supabase = requestUrl.origin === 'https://api.supabase.com'
      const gandi=requestUrl.origin==='https://api.gandi.net'
      const gitlab=requestUrl.origin==='https://gitlab.com'
      const hostinger=requestUrl.origin===hostingerOrigin
      if(hostinger&&response.ok&&(response.status!==200||['link','content-range','x-next-page','x-pagination','x-total','x-total-count','x-total-pages'].some(h=>responseHeaders.has(h))))throw new ProviderError('invalid_response')
      if((gandi||gitlab)&&response.ok&&(response.status!==200||response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      if (supabase && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      const digitalOcean = requestUrl.origin === 'https://api.digitalocean.com'
      const elevenlabs = requestUrl.origin === 'https://api.elevenlabs.io'
      const mailjet=auth==='mailjet'
      const plivo=requestUrl.origin===plivoOrigin
      const hanzo=requestUrl.origin===hanzoOrigin
      if(hanzo&&response.ok&&(response.status!==200||['content-range','link','x-next-page','x-next-cursor','x-pagination','x-total-count'].some(h=>responseHeaders.has(h))))throw new ProviderError('invalid_response')
      if(plivo&&response.ok&&(response.status!==200||['content-range','link','x-next-page','x-pagination'].some(h=>responseHeaders.has(h))))throw new ProviderError('invalid_response')
      if(mailjet&&response.ok&&(response.status!==200||['content-range','link','x-next-page','x-pagination'].some(h=>responseHeaders.has(h)))) throw new ProviderError('invalid_response')
      if (elevenlabs && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      const twilio = auth === 'twilio'
      if (twilio && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      const fal = requestUrl.origin === 'https://api.fal.ai'
      const turso = requestUrl.origin === 'https://api.turso.tech'
      if (turso && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      if (fal && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      const brightData = requestUrl.origin === 'https://api.brightdata.com'
      const wasabi = auth === 'wasabi-stats'
      const mailgun = auth === 'mailgun'
      if (mailgun && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      if (wasabi && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      const cloudinary = auth === 'cloudinary'
      if (cloudinary && response.ok && (response.status!==200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      if (brightData && response.ok && (response.status !== 200 || response.headers.has('content-range'))) throw new ProviderError('invalid_response')
      const linode = requestUrl.origin === 'https://api.linode.com'
      const aircloud = requestUrl.origin === 'https://plane.aircloud.dev'
      if (aircloud && response.ok && response.headers.has('content-range')) throw new ProviderError('invalid_response')
      const railway = requestUrl.href === 'https://backboard.railway.com/graphql/v2'
      const vultr = requestUrl.origin === 'https://api.vultr.com'
      const northflank = requestUrl.origin === 'https://api.northflank.com'
      const runpod = requestUrl.origin === 'https://api.runpod.io'
      const dnsimple = requestUrl.origin === 'https://api.dnsimple.com'
      const atlasCloud = requestUrl.origin === 'https://api.atlascloud.ai'
      const novita = requestUrl.origin === 'https://api.novita.ai'
      const mistral = requestUrl.origin === mistralOrigin
      const mistralInventory = mistral && auth === 'bearer' && mistralInventoryPath(requestUrl.pathname)
      if (mistralInventory && response.ok && (response.status !== 200 || ['content-range','link','x-next-cursor','x-next-page',
        'x-has-more','x-pagination','x-total-count','x-total-pages'].some(header => responseHeaders.has(header)))) {
        throw new ProviderError('invalid_response')
      }
      if (mistralInventory && response.status === 429) throw new ProviderError('rate_limited',retryTimestamp(response),429)
      const matmul = requestUrl.origin === 'https://api.matmul.cloud'
      if (matmul && response.ok && response.headers.has('content-range')) throw new ProviderError('invalid_response')
      const betterstack = requestUrl.origin === 'https://betterstack.com'
      const grafanaBilledUsage = requestUrl.origin === 'https://grafana.com' &&
        /^\/api\/orgs\/[^/]+\/billed-usage$/.test(requestUrl.pathname)
      const vercelCharges = requestUrl.origin === 'https://api.vercel.com' && requestUrl.pathname === '/v1/billing/charges'
      const completeOnly = auth === 'atlas-billing' || auth === 'oci-usage' || auth === 'aws-freetier' || auth === 'datadog' ||
        auth === 'aivenv1' || auth === 'clickhouse-cloud' || auth === 'elastic-api-key' || auth === 'github' || auth === 'qdrant' ||
        auth === 'x-auth-token' || auth === 'fastly' || auth === 'x-lsw-auth' || format === 'jsonl' || digitalOcean || linode || vultr ||
        requestUrl.origin === 'https://api.upcloud.com' || requestUrl.origin === 'https://api.ionos.com' || grafanaBilledUsage ||
        northflank || runpod || dnsimple || aircloud || auth === 'hyperstack' ||
        requestUrl.origin === 'https://api.apify.com' || requestUrl.origin === 'https://api.venice.ai'
      if ((completeOnly || atlasCloud || novita || betterstack || railway || matmul) && response.ok && response.status !== 200) throw new ProviderError('invalid_response')
      if ((auth === 'atlas-billing' || auth==='convertapi-report-read') && response.status === 503) throw new ProviderError('upstream_error',retryTimestamp(response),503)
      if (response.ok && (runpod || auth === 'hyperstack' || grafanaBilledUsage || atlasCloud || novita || betterstack || mistral || matmul ||
        circleci || civo || elevenlabs || turso || twilio || bunny || supabase || cloudinary || brightData || aircloud || wasabi || fal || mailgun || vercelCharges ||
        (auth === 'github' && !requestUrl.pathname.endsWith('/budgets')))) {
        const links = response.headers.get('link') ?? ''
        if (/;\s*rel\s*=\s*(?:"(?:[^"\s]+\s+)*next(?:\s+[^"\s]+)*"|next)(?=\s*(?:[,;]|$))/i.test(links)) {
          throw new ProviderError('invalid_response')
        }
      }
      if (auth === 'github') {
        const rateLimit = await githubRateLimitError(response,controller.signal)
        if (rateLimit) throw rateLimit
      }
      if ((response.status===429||response.status===503)&&isOpenAIReport(requestUrl)) {
        const body=response.status===429?await readJson(response,controller.signal,undefined,
          {readErrorBody:true,rejectDuplicateKeys:true,maxBytes:8192}).catch(()=>undefined):undefined
        throw openaiReportError(response,body,retryTimestamp(response))
      }
      if (vercelCharges && response.status === 503) {
        const body = await readJson(response,controller.signal,undefined,
          {readErrorBody:true,rejectDuplicateKeys:true,maxBytes:8192}).then(payload => object(object(payload).error)).catch(() => undefined)
        const code = body?.code === 'billing_data_rate_limited' ? 'rate_limited' : 'upstream_error'
        throw new ProviderError(code,retryTimestamp(response),503)
      }
      if (vercelCharges && response.ok && (responseHeaders.has('content-range') ||
          ['x-next-cursor','x-next-page','x-continuation-token'].some(name => responseHeaders.get(name)?.trim()) ||
          !/^(?:false|0)?$/i.test(responseHeaders.get('x-has-more') ?? '') ||
          Number(responseHeaders.get('x-total-pages')) > 1)) throw new ProviderError('invalid_response')
      if (response.status === 429) {
        if (cloudflareRegistrar) throw new ProviderError('rate_limited',retryTimestamp(response),429)
        if (mailgun) {
          const reset=response.headers.get('x-ratelimit-reset')?.trim()
          const milliseconds=reset && /^\d+$/.test(reset)?Number(reset):undefined
          throw new ProviderError('rate_limited',retryTimestamp(response) ??
            (Number.isSafeInteger(milliseconds)?milliseconds:undefined),429)
        }
        if (sentry) throw new ProviderError('rate_limited',retryTimestamp(response,'sentry'),429)
        if (auth==='serpex-report-read') throw new SerpexRateLimitError(response.headers,retryTimestamp(response))
        if (isAccountReportAuth(auth)||isScrapingUsageAuth(auth)||isSearchReportAuth(auth)) throw new ProviderError('rate_limited',retryTimestamp(response),429)
        if (auth==='pdfshift-report-read') throw new ProviderError('rate_limited',retryTimestamp(response,'unix'),429)
        if (auth==='sendgrid-report-read') throw rateLimitError(response,'unix')
        if (auth === 'fastly') throw new ProviderError('rate_limited',retryTimestamp(response,'fastly'),429)
        throw rateLimitError(response,digitalOcean || hetzner ? 'digitalocean' : auth === 'datadog' || northflank || supabase ? 'relative' :
          linode || dnsimple || railway || requestUrl.origin === 'https://api.vercel.com' ? 'unix' : undefined)
      }
      if (auth==='serpex-report-read'&&response.status===503)
        throw new ProviderError('upstream_error',retryTimestamp(response),503)
      if ((cloudflareBillingEvidence || cloudflareBillableUsage || cloudflareRegistrar) && response.status === 503)
        throw new ProviderError('upstream_error',retryTimestamp(response),503)
      if (cloudinary && response.status === 420) {
        const reset=Date.parse(response.headers.get('x-featureratelimit-reset') ?? '')
        throw new ProviderError('rate_limited',retryTimestamp(response) ?? (Number.isFinite(reset) ? reset : undefined),420)
      }
      const openaiCosts = requestUrl.origin === 'https://api.openai.com' && requestUrl.pathname === '/v1/organization/costs'
      const openRouterReport = requestUrl.origin === 'https://openrouter.ai' &&
        ['/api/v1/activity','/api/v1/credits'].includes(requestUrl.pathname)
      const payload = await readJson(response,controller.signal,format,{
        rejectDuplicateKeys:cloudflareBillingEvidence || cloudflareBillableUsage || cloudflareAccountMetrics || cloudflareRegistrar || mistralInventory || githubRepositoryUsage || upstashProductStats || openaiCosts || openRouterReport || vercelCharges || auditedAccountReport || saasReport || aiAccount || email || dataForSeo || nano || hanzo || bird || plivo || telnyx || mailjet || mailgun || mailersend || hostinger || hetzner || circleci || civo || gitlab || sentry || elevenlabs || bunny || gandi || turso || twilio || turso || supabase || brightData || aircloud || matmul || cloudinary || wasabi || fal,
        ...(auditedAccountReport||saasReport||dataForSeo||hanzo&&requestUrl.pathname===hanzoRoutes.usage||aiAccount&&requestUrl.searchParams.has('limit')?{maxBytes:1024*1024}:{})
      })
      return {payload,headers:response.headers,status:response.status}
    })()])
  } catch (error) {
    if (controller.signal.aborted) throw new ProviderError('timeout')
    if (error instanceof ProviderError) throw error
    throw new ProviderError('upstream_error')
  } finally {
    externalSignal?.removeEventListener('abort',abort!)
    clearTimeout(timer)
    controller.abort()
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {})
  }
}

export const cloudflareZonePageLimit = 10_000
export const cloudflareZonePageSize = 50
const cloudflareApiOrigin = 'https://api.cloudflare.com'
const cloudflareId = /^[a-f\d]{32}$/i
const cloudflareSubscriptionId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/

type CloudflareZoneBillingRead =
  | {kind:'zones'; page:number}
  | {kind:'zone' | 'zone-subscription'; zoneId:string}
  | {kind:'account-subscription'; subscriptionId:string}

export async function fetchCloudflareZoneBilling(manifest:Manifest, credentials:Record<string,string>,
  read:CloudflareZoneBillingRead, fetcher:typeof fetch) {
  validateManifests([manifest])
  if (manifest.id !== 'cloudflare' || manifest.allowedOrigins.length !== 1 ||
      manifest.allowedOrigins[0] !== cloudflareApiOrigin ||
      !['accountId','apiKey'].every(id => manifest.fields.some(field => field.id === id && field.required))) {
    throw new ProviderError('invalid_manifest')
  }
  validateCredentials(manifest,credentials)
  const accountId = credentials.accountId!
  let url: URL
  switch (read.kind) {
    case 'zones':
      if (!Number.isSafeInteger(read.page) || read.page < 1 || read.page > cloudflareZonePageLimit) {
        throw new ProviderError('unsupported_cursor')
      }
      url = new URL('/client/v4/zones',cloudflareApiOrigin)
      url.search = new URLSearchParams({
        'account.id':accountId, page:String(read.page), per_page:String(cloudflareZonePageSize),
        order:'name', direction:'asc', type:'full,partial,secondary,internal'
      }).toString()
      break
    case 'zone':
    case 'zone-subscription':
      if (typeof read.zoneId !== 'string' || !cloudflareId.test(read.zoneId)) throw new ProviderError('invalid_response')
      url = new URL('/client/v4/zones/' + read.zoneId + (read.kind === 'zone-subscription' ? '/subscription' : ''),cloudflareApiOrigin)
      break
    case 'account-subscription':
      if (typeof read.subscriptionId !== 'string' || !cloudflareSubscriptionId.test(read.subscriptionId)) {
        throw new ProviderError('invalid_response')
      }
      url = new URL('/client/v4/accounts/' + accountId + '/subscriptions/' + read.subscriptionId,cloudflareApiOrigin)
      break
    default:
      throw new ProviderError('invalid_response')
  }
  const {payload,status} = await fetchProviderJson(url,() => ({
    method:'GET',headers:{accept:'application/json',authorization:'Bearer ' + credentials.apiKey}
  }),fetcher,timeoutMs,'cloudflare-zone-billing')
  return {payload,status}
}

// Neon's default is 10 projects per page. Each project can include up to 31 requested daily buckets.
export const neonComputePageSize = 10
export const neonPaidStorageMeters = ['root_branch_bytes_month','child_branch_bytes_month','instant_restore_bytes_month',
  'snapshot_storage_bytes_month','object_storage_bytes_month'] as const
export const neonPaidTransferMeters = {publicBytes:'public_network_transfer_bytes',privateBytes:'private_network_transfer_bytes'} as const

const neonOrigin = 'https://console.neon.tech'
const neonProjectId = /^[a-z0-9-]{1,60}$/
export const neonBranchPageSize = 20

function neonOrganizationId(manifest:Manifest,credentials:Record<string,string>) {
  if (manifest.id !== 'neon' || manifest.allowedOrigins.length !== 1 || manifest.allowedOrigins[0] !== neonOrigin) {
    throw new ProviderError('invalid_manifest')
  }
  validateCredentials(manifest,credentials)
  const orgId = credentials.organizationId
  if (!orgId || !neonProjectId.test(orgId) || !credentials.apiKey) throw new ProviderError('invalid_credentials')
  return orgId
}

async function getNeonEvidence(url:URL,credentials:Record<string,string>,fetcher:typeof fetch) {
  return (await fetchProviderJson(url,() => ({
    method:'GET',headers:{accept:'application/json',authorization:'Bearer ' + credentials.apiKey}
  }),fetcher,timeoutMs,'neon-evidence')).payload
}

export async function fetchNeonOrgScopePage(manifest:Manifest,credentials:Record<string,string>,
  read:'auth'|'members'|'projects',fetcher:typeof fetch) {
  const orgId = neonOrganizationId(manifest,credentials)
  let path:string
  switch (read) {
    case 'auth': path = '/api/v2/auth'; break
    case 'members': path = '/api/v2/organizations/' + orgId + '/members'; break
    case 'projects': path = '/api/v2/projects'; break
    default: throw new ProviderError('invalid_response')
  }
  const url = new URL(path,neonOrigin)
  if (read === 'projects') url.search = new URLSearchParams({org_id:orgId,limit:'2'}).toString()
  return getNeonEvidence(url,credentials,fetcher)
}

export async function fetchNeonBranchPage(manifest:Manifest,credentials:Record<string,string>,projectId:string,
  fetcher:typeof fetch,cursor?:string) {
  neonOrganizationId(manifest,credentials)
  if (typeof projectId !== 'string' || !neonProjectId.test(projectId)) throw new ProviderError('invalid_response')
  const url = new URL('/api/v2/projects/' + projectId + '/branches',neonOrigin)
  url.search = new URLSearchParams({limit:String(neonBranchPageSize),include_deleted:'false',sort_by:'created_at',sort_order:'asc'}).toString()
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || !cursor || cursor.length > 1024 || /[\u0000-\u001f\u007f]/.test(cursor)) throw new ProviderError('unsupported_cursor')
    url.searchParams.set('cursor',cursor)
  }
  return getNeonEvidence(url,credentials,fetcher)
}

export async function fetchNeonComputePage(manifest:Manifest,credentials:Record<string,string>,fetcher:typeof fetch,
  range?:{start:string;end:string;cursor?:string;includeStorage?:boolean;includeTransfer?:boolean}) {
  const orgId = neonOrganizationId(manifest,credentials)
  const url = new URL(range ? '/api/v2/consumption_history/v2/projects' : '/api/v2/organizations/' + orgId,neonOrigin)
  if (range) {
    const metrics = ['compute_unit_seconds']
    if (range.includeStorage) metrics.push(...neonPaidStorageMeters)
    if (range.includeTransfer) metrics.push(...Object.values(neonPaidTransferMeters))
    url.search = new URLSearchParams({org_id:orgId,granularity:'daily',metrics:metrics.join(','),
      from:range.start + 'T00:00:00.000Z',to:range.end + 'T00:00:00.000Z',limit:String(neonComputePageSize)}).toString()
    if (range.cursor !== undefined) url.searchParams.set('cursor',range.cursor)
  }
  return getNeonEvidence(url,credentials,fetcher)
}

export async function fetchAwsCostExplorerPage(credentials: Record<string,string>, input: AwsCostExplorerInput, now: Date,
  token: string | undefined, fetcher: typeof fetch, signal?: AbortSignal) {
  return (await fetchProviderJson(new URL(awsCostExplorerEndpoint),() => awsCostExplorerRequest(credentials,input,now,token),
    fetcher,timeoutMs,'aws-cost-explorer',undefined,signal)).payload
}

export async function fetchBirdReport(manifest:Manifest,auth:BirdAuth,path:string,date:string|undefined,fetcher:typeof fetch,deadline=timeoutMs){
  const {url,authorization}=birdRequest(manifest,auth,path,date)
  return (await fetchProviderJson(url,()=>({method:'GET',headers:{authorization,accept:'application/json'}}),fetcher,deadline,'bird')).payload
}

/** This closure owns the credential and binds one reviewed read to one fixed HTTPS origin. */
export function createProviderHttp(manifest: Manifest, endpoint: Endpoint, credentials: Record<string,string>, fetcher: typeof fetch, deadline = timeoutMs, asOf?: string): ProviderContext['http'] {
  if (endpoint.auth==='sumo-oauth') sumoOAuthCredential(manifest,credentials)
  else validateCredentials(manifest, credentials)
  if (manifest.id === 'mistral' && (credentials.mistralScope === 'standard' || mistralInventoryPath(endpoint.path))) {
    const {path} = endpoint
    if (!Object.hasOwn(credentials,'mistralScope') || credentials.mistralScope !== 'standard' ||
        endpoint.auth !== 'bearer' || !mistralInventoryPath(path) || endpoint.pageParameter !== 'page' ||
        manifest.allowedOrigins.length !== 1 || manifest.allowedOrigins[0] !== mistralOrigin ||
        Object.keys(endpoint).some(key => !['path','auth','pageParameter','source','decode','pagination','refreshMetrics'].includes(key))) {
      throw new ProviderError('invalid_manifest')
    }
    let nextPage = 0
    return {origin:mistralOrigin,async get(page = 0) {
      if (page !== nextPage || nextPage >= mistralMaxPages) throw new ProviderError('unsupported_cursor')
      nextPage++
      const url = new URL(path,mistralOrigin)
      url.searchParams.set('page',String(page))
      url.searchParams.set('page_size',String(mistralPageSize))
      if (path === '/v1/files') url.searchParams.set('include_total','true')
      else {
        url.searchParams.set('created_by_me','false')
        url.searchParams.set('order_by','-created')
      }
      return (await fetchProviderJson(url,() => ({method:'GET',headers:{
        accept:'application/json',authorization:'Bearer '+credentials.apiKey
      }}),fetcher,deadline,'bearer')).payload
    }}
  }
  if(isAimlapiRead(manifest,endpoint)){
    const read=aimlapiRead(manifest,endpoint,credentials)
    let pages=0,next:string|undefined
    const seen=new Set<string>()
    return {origin:read.url.origin,async get(cursor){
      if(pages>=(read.ledger?aimlapiLedgerMaxPages:1)||
        (!pages?cursor!==undefined:typeof cursor!=='string'||cursor!==next||seen.has(cursor)))throw new ProviderError('unsupported_cursor')
      const url=new URL(read.url)
      if(typeof cursor==='string'){
        seen.add(cursor)
        url.searchParams.set('cursor',cursor)
      }
      pages++
      next=undefined
      const {payload}=await fetchProviderJson(url,()=>read.init,fetcher,deadline,endpoint.auth)
      if(read.ledger){
        next=aimlapiNextLedgerCursor(payload)
        if(next!==undefined&&seen.has(next))throw new ProviderError('invalid_response')
      }
      return payload
    }}
  }
  if(isSearchReport(manifest.id,endpoint)||isScrapingUsage(manifest.id,endpoint)||isAccountReport(manifest.id,endpoint)||isWorkspaceReport(manifest.id,endpoint)||isOperationsReport(manifest.id,endpoint)||isDocumentReport(manifest,endpoint)||isRegistrarReport(manifest,endpoint)||isCommunicationReport(manifest.id,endpoint)){
    const {url,init}=isSearchReport(manifest.id,endpoint)?searchReportRead(manifest,endpoint,credentials):
      isScrapingUsage(manifest.id,endpoint)?scrapingUsageRead(manifest,endpoint,credentials):
      isAccountReport(manifest.id,endpoint)?accountReportRead(manifest,endpoint,credentials):
      isWorkspaceReport(manifest.id,endpoint)?workspaceReportRead(manifest,endpoint,credentials):
      isOperationsReport(manifest.id,endpoint)?operationsReportRead(manifest,endpoint,credentials):
      isDocumentReport(manifest,endpoint)?documentReportRead(manifest,endpoint,credentials):
      isRegistrarReport(manifest,endpoint)?registrarReportRead(manifest,endpoint,credentials):communicationReportRead(manifest,endpoint,credentials)
    let used=false
    return {origin:url.origin,async get(cursor){
      if(used||cursor!==undefined)throw new ProviderError('unsupported_cursor')
      used=true
      return (await fetchProviderJson(url,()=>init,fetcher,deadline,endpoint.auth)).payload
    }}
  }
  if (['algolia','segment','sumologic'].includes(manifest.id)||endpoint.segmentRead!==undefined||endpoint.algoliaIndex!==undefined||endpoint.auth==='sumo-oauth') {
    const read=auditedSaasRead(manifest,endpoint,credentials,asOf)
    let pages=0,next:string|number|undefined
    const seen=new Set<string|number>()
    return {origin:read.url.origin,async get(cursor){
      if (pages>=read.maxPages||(!pages?cursor!==undefined:cursor===undefined||cursor!==next||seen.has(cursor))) {
        throw new ProviderError('unsupported_cursor')
      }
      const url=new URL(read.url)
      if (cursor!==undefined) {
        url.searchParams.set(read.cursorParam,String(cursor))
        seen.add(cursor)
      }
      pages++
      next=undefined
      const {payload}=await fetchProviderJson(url,()=>read.init,fetcher,deadline,endpoint.auth)
      next=read.next(payload,pages-1)
      return payload
    }}
  }
  if (isAiAccountProvider(manifest.id)||endpoint.moonshotRead!==undefined) {
    const read=aiAccountRead(manifest,endpoint,credentials,asOf)
    let pages=0,next:string|undefined
    const seen=new Set<string>()
    return {origin:read.url.origin,async get(cursor){
      if (pages>=read.maxPages||(!pages?cursor!==undefined:typeof cursor!=='string'||cursor!==next||seen.has(cursor))) {
        throw new ProviderError('unsupported_cursor')
      }
      const url=new URL(read.url)
      if (typeof cursor==='string') {
        url.searchParams.set(read.cursorParam,cursor)
        seen.add(cursor)
      }
      pages++
      next=undefined
      const {payload}=await fetchProviderJson(url,()=>({method:'GET',headers:read.headers}),fetcher,deadline,'bearer')
      next=read.next(payload)
      return payload
    }}
  }
  if(isEmailProvider(manifest.id)||endpoint.resendRead!==undefined||['postmark','postmark-account','brevo'].includes(endpoint.auth)){
    const {url,headers}=emailRead(manifest,endpoint,credentials,asOf)
    let used=false
    return {async get(cursor){
      if(cursor!==undefined||used)throw new ProviderError('unsupported_cursor')
      used=true
      return (await fetchProviderJson(url,()=>({method:'GET',headers}),fetcher,deadline,endpoint.auth)).payload
    }}
  }
  if(manifest.id==='hanzo'){
    if(endpoint.auth!=='bearer'||manifest.allowedOrigins.length!==1||manifest.allowedOrigins[0]!==hanzoOrigin||
      Object.keys(endpoint).some(key=>!['path','auth','source','decode','refreshMetrics'].includes(key)))throw new ProviderError('invalid_manifest')
    const url=hanzoUrl(endpoint.path,asOf)
    const invoices=endpoint.path===hanzoRoutes.invoices
    let pages=0,next:unknown
    return {async get(cursor){
      if(pages>=(invoices?hanzoInvoicePages:1)||(!pages?cursor!==undefined:
        !invoices||typeof cursor!=='string'||cursor!==next||cursor!==btoa(String(pages*hanzoInvoiceSize)).replace(/=+$/,'')))throw new ProviderError('unsupported_cursor')
      const request=new URL(url)
      if(typeof cursor==='string')request.searchParams.set('cursor',cursor)
      pages++
      next=undefined
      const {payload}=await fetchProviderJson(request,()=>({method:'GET',headers:{
        authorization:'Bearer '+credentials.apiKey,accept:'application/json'
      }}),fetcher,deadline,'bearer')
      if(invoices)next=object(payload).cursor
      return payload
    }}
  }
  if(manifest.id==='dataforseo'||endpoint.dataForSeoRead!==undefined){
    if(manifest.id!=='dataforseo'||endpoint.auth!=='basic'||!manifest.allowedOrigins.includes(dataForSeoOrigin)||
      endpoint.origin||endpoint.json||endpoint.emptyPost||endpoint.graphql||endpoint.window||endpoint.pageParameter||endpoint.responseFormat) {
      throw new ProviderError('invalid_manifest')
    }
    const {url,body}=dataForSeoRequest(endpoint.path,endpoint.dataForSeoRead,asOf)
    const username=credentials.username
    if(!username||username.includes(':'))throw new ProviderError('invalid_credentials')
    const headers:Record<string,string>={accept:'application/json',authorization:'Basic '+btoa(username+':'+credentials.apiKey)}
    if(body)headers['content-type']='application/json'
    return {get:async page=>{
      if(page!==undefined)throw new ProviderError('unsupported_cursor')
      return (await fetchProviderJson(url,()=>({method:body?'POST':'GET',headers,...(body?{body:JSON.stringify([body])}:{})}),
        fetcher,deadline,'basic')).payload
    }}
  }
  if(manifest.id==='nanogpt'){
    const {url,init}=nanoRequest(manifest,endpoint,credentials.apiKey!)
    let used=false
    return {async get(cursor){
      if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
      if(used)throw new ProviderError('upstream_error')
      used=true
      return (await fetchProviderJson(url,()=>init,fetcher,deadline,endpoint.auth)).payload
    }}
  }
  if(manifest.id==='bird'||endpoint.auth==='bird'){
    if(manifest.id!=='bird'||endpoint.auth!=='bird'||endpoint.path!=='/balance'||Object.keys(endpoint).some(k=>!['path','auth','source','decode','refreshMetrics','allowEmpty'].includes(k)))throw new ProviderError('invalid_manifest')
    let used=false
    return {async get(cursor){
      if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
      if(used)throw new ProviderError('upstream_error')
      used=true
      return fetchBirdReport(manifest,birdManual(credentials.apiKey!),'/balance',undefined,fetcher,deadline)
    }}
  }
  if(manifest.id==='plivo'||endpoint.plivoRead!==undefined){
    if(manifest.id!=='plivo'||endpoint.auth!=='basic'||manifest.allowedOrigins.length!==1||manifest.allowedOrigins[0]!==plivoOrigin||
      Object.keys(endpoint).some(k=>!['path','auth','plivoRead','source','decode','resourceId','refreshMetrics'].includes(k)))throw new ProviderError('invalid_manifest')
    const url=plivoUrl(endpoint.plivoRead,endpoint.path,credentials.authId!,asOf)
    const max=endpoint.plivoRead==='day'?plivoDayPages:1
    let pages=0,next:unknown
    const seen=new Set<string>()
    return {async get(cursor){
      if(pages>=max||(!pages?cursor!==undefined:typeof cursor!=='string'||cursor!==next||seen.has(cursor)))throw new ProviderError('unsupported_cursor')
      const request=new URL(url)
      if(typeof cursor==='string'){
        request.searchParams.set('page_token',plivoCursor(cursor))
        seen.add(cursor)
      }
      pages++
      next=undefined
      const {payload}=await fetchProviderJson(request,()=>({method:'GET',headers:{accept:'application/json',
        authorization:'Basic '+btoa(credentials.authId+':'+credentials.apiKey)}}),fetcher,deadline,'basic')
      if(endpoint.plivoRead==='day')next=object(object(payload).meta).next_page_token
      return payload
    }}
  }
  if(manifest.id==='mailjet'||endpoint.auth==='mailjet'){
    if(manifest.id!=='mailjet'||endpoint.auth!=='mailjet'||Object.keys(endpoint).some(k=>
      !['path','auth','history','window','source','decode','allowEmpty','optionalPermission','refreshMetrics'].includes(k)))throw new ProviderError('invalid_manifest')
    const url=mailjetUrl(endpoint.path,credentials.apiRegion,endpoint.window,asOf)
    if(!manifest.allowedOrigins.includes(url.origin))throw new ProviderError('invalid_manifest')
    let used=false
    return {async get(cursor){
      if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
      if(used)throw new ProviderError('upstream_error')
      used=true
      return (await fetchProviderJson(url,()=>({method:'GET',headers:{
        authorization:'Basic '+btoa(credentials.keyId+':'+credentials.apiKey),accept:'application/json'
      }}),fetcher,deadline,'mailjet')).payload
    }}
  }
  if(manifest.id==='mailersend'||endpoint.mailersendRead){
    if(manifest.id!=='mailersend'||manifest.allowedOrigins.length!==1||manifest.allowedOrigins[0]!==mailersendOrigin||endpoint.auth!=='bearer'||
      Object.keys(endpoint).some(k=>!['path','auth','window','history','source','decode','mailersendRead','refreshMetrics','decodeResourceRefresh'].includes(k)))throw new ProviderError('invalid_manifest')
    const url=mailersendUrl(endpoint.path,endpoint.window,endpoint.mailersendRead,asOf)
    let used=false
    return {async get(cursor){
      if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
      if(used)throw new ProviderError('upstream_error')
      used=true
      return (await fetchProviderJson(url,()=>({method:'GET',headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json'}}),fetcher,deadline,'bearer')).payload
    }}
  }
  if(manifest.id==='civo'){
    if(manifest.allowedOrigins.length!==1 || manifest.allowedOrigins[0]!==civoOrigin || endpoint.auth!=='bearer' ||
      Object.keys(endpoint).some(key=>!['path','auth','window','history','source','decode','decodeResponse','allowEmpty','refreshMetrics'].includes(key))) {
      throw new ProviderError('invalid_manifest')
    }
    const url=civoUrl(endpoint.path,endpoint.window,asOf)
    let used=false
    return {async get(cursor){
      if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
      if(used)throw new ProviderError('upstream_error')
      used=true
      return (await fetchProviderJson(url,()=>({method:'GET',headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json'}}),
        fetcher,deadline,'bearer')).payload
    }}
  }
  if(manifest.id==='hetzner'){
    if(manifest.allowedOrigins.length!==1 || manifest.allowedOrigins[0]!=='https://api.hetzner.cloud' || endpoint.auth!=='bearer' ||
      endpoint.origin!==undefined || endpoint.json || endpoint.emptyPost || endpoint.graphql || endpoint.pageParameter || endpoint.responseFormat ||
      endpoint.awsOperation || endpoint.awsNextToken || endpoint.ociGrouping || endpoint.mistralUsage || endpoint.gitlabRead)throw new ProviderError('invalid_manifest')
    const url=hetznerUrl(endpoint.path,credentials.serverId,asOf,endpoint.window)
    let used=false
    return {async get(cursor){
      if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
      if(used)throw new ProviderError('upstream_error')
      used=true
      const response=await fetchProviderJson(url,()=>({method:'GET',headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json'}}),
        fetcher,deadline,'bearer')
      hetznerLinks(response.headers.get('link'),url,response.payload)
      return response.payload
    }}
  }
  if(manifest.id==='circleci'){
    if(manifest.allowedOrigins.length!==1 || manifest.allowedOrigins[0]!=='https://circleci.com' || endpoint.auth!=='bearer' ||
      ![circleciInsightsPath,circleciOrganizationPath].includes(endpoint.path) || endpoint.origin!==undefined || endpoint.json ||
      endpoint.graphql || endpoint.emptyPost || endpoint.window || endpoint.pageParameter || endpoint.responseFormat || endpoint.awsOperation ||
      endpoint.awsNextToken || endpoint.ociGrouping || endpoint.mistralUsage)throw new ProviderError('invalid_manifest')
    const path=endpoint.path.replace('{vcs}',credentials.vcs!).replace('{organization}',credentials.organization!)
    let used=false
    return {async get(cursor){
      if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
      if(used)throw new ProviderError('upstream_error')
      used=true
      return (await fetchProviderJson(new URL(path,'https://circleci.com'),()=>({method:'GET',
        headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json'}}),fetcher,deadline,'bearer')).payload
    }}
  }
  if(manifest.id==='sentry') {
    const inventory=endpoint.path===sentryInventoryPath
    const base=sentryUrl(endpoint.path,credentials,asOf)
    if(!manifest.allowedOrigins.includes(base.origin) || endpoint.auth!=='bearer' || endpoint.origin!==undefined || endpoint.json ||
      endpoint.emptyPost || endpoint.responseFormat || endpoint.graphql || endpoint.awsOperation || endpoint.awsNextToken || endpoint.ociGrouping ||
      endpoint.mistralUsage || endpoint.window!==(inventory?undefined:'previous_utc_day_start_end') ||
      endpoint.pageParameter!==(inventory?'cursor_only':undefined)) throw new ProviderError('invalid_manifest')
    let used=false
    return {async get(cursor){
      if(used) throw new ProviderError('upstream_error')
      used=true
      const url=sentryUrl(endpoint.path,credentials,asOf,cursor)
      const response=await fetchProviderJson(url,()=>({method:'GET',headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json'}}),fetcher,deadline,'bearer')
      return inventory?{items:response.payload,next:sentryNext(response.headers.get('link'),url)}:response.payload
    }}
  }
  if(manifest.id==='hostinger'||endpoint.hostingerRead){
    if(manifest.id!=='hostinger'||!manifest.allowedOrigins.includes(hostingerOrigin)||endpoint.auth!=='bearer'||
      Object.keys(endpoint).some(k=>!['path','auth','hostingerRead','decode','decodeResponse','source','allowEmpty'].includes(k)))throw new ProviderError('invalid_manifest')
    const url=hostingerUrl(endpoint.path,endpoint.hostingerRead,asOf)
    let used=false
    return {async get(cursor){
      if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
      if(used)throw new ProviderError('upstream_error')
      used=true
      return (await fetchProviderJson(url,()=>({method:'GET',headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json','content-type':'application/json'}}),fetcher,deadline,'bearer')).payload
    }}
  }
  if(manifest.id==='gitlab'||endpoint.gitlabRead){
    if(manifest.id!=='gitlab'||!manifest.allowedOrigins.includes('https://gitlab.com')||!endpoint.gitlabRead||
      endpoint.auth!=='bearer'||Object.keys(endpoint).some(key=>!['auth','path','gitlabRead'].includes(key)))throw new ProviderError('invalid_manifest')
    return gitlabHttp(endpoint.path,endpoint.gitlabRead,asOf,(url,body)=>fetchProviderJson(url,()=>({
      method:body?'POST':'GET',headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json',...(body?{'content-type':'application/json'}:{})},body
    }),fetcher,deadline,'bearer'))
  }
  if(manifest.id==='gandi'){
    if(!manifest.allowedOrigins.includes('https://api.gandi.net')||endpoint.auth!=='bearer'||endpoint.origin!==undefined||
      endpoint.window||endpoint.json||endpoint.graphql||endpoint.emptyPost||endpoint.responseFormat||endpoint.awsOperation||endpoint.awsNextToken||
      endpoint.ociGrouping||endpoint.mistralUsage||endpoint.pageParameter||
      ![gandiOrganizationsPath,gandiInfoPath,gandiDomainsPath].includes(endpoint.path)||
      (endpoint.path!==gandiOrganizationsPath&&!credentials.organizationId)) throw new ProviderError('invalid_manifest')
    let used=false
    return {async get(cursor){
      if(cursor!==undefined) throw new ProviderError('unsupported_cursor')
      if(used) throw new ProviderError('upstream_error')
      used=true
      return readGandi(endpoint.path,credentials.organizationId,url=>fetchProviderJson(url,()=>({method:'GET',
        headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json'}}),fetcher,deadline,'bearer'))
    }}
  }
  if (manifest.id === 'turso') {
    const origin='https://api.turso.tech'
    const database=endpoint.path===tursoDatabasePath
    if (!manifest.allowedOrigins.includes(origin) || endpoint.auth!=='bearer' || endpoint.origin!==undefined ||
      endpoint.json || endpoint.graphql || endpoint.emptyPost || endpoint.responseFormat || endpoint.awsOperation || endpoint.awsNextToken ||
      endpoint.ociGrouping || endpoint.mistralUsage || endpoint.pageParameter ||
      (database ? !credentials.databaseId || endpoint.window!=='previous_utc_day_from_to' :
        endpoint.window!==undefined || ![tursoInventoryPath,...tursoAccountPaths].includes(endpoint.path))) throw new ProviderError('invalid_manifest')
    const path=endpoint.path.replace('{organization}',credentials.organization!).replace('{databaseId}',credentials.databaseId??'')
    const url=new URL(path,origin)
    if(database){
      const period=previousUtcDay(instant(asOf,true))
      url.searchParams.set('from',period.periodStart)
      url.searchParams.set('to',period.periodEnd)
    }
    let used=false
    return {async get(cursor){
      if(cursor!==undefined) throw new ProviderError('unsupported_cursor')
      if(used) throw new ProviderError('upstream_error')
      used=true
      return (await fetchProviderJson(url,()=>({method:'GET',headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json'}}),fetcher,deadline,'bearer')).payload
    }}
  }
  if (manifest.id === 'twilio' || endpoint.auth === 'twilio') {
    if (manifest.id !== 'twilio' || endpoint.auth !== 'twilio' || endpoint.origin !== undefined || endpoint.json || endpoint.window || endpoint.graphql ||
      endpoint.emptyPost || endpoint.responseFormat || endpoint.pageParameter || endpoint.awsOperation || endpoint.awsNextToken ||
      endpoint.ociGrouping || endpoint.mistralUsage) throw new ProviderError('invalid_manifest')
    return twilioReader(manifest,endpoint.path,credentials,asOf,async(url,init)=>
      (await fetchProviderJson(url,()=>init,fetcher,deadline,'twilio')).payload)
  }
  if (manifest.id === 'bunny') {
    const inventory=endpoint.path===bunnyInventoryPath
    const stats=endpoint.path===bunnyDailyPath || endpoint.path.startsWith(bunnyDailyPath+'&pullZone=')
    if (!manifest.allowedOrigins.includes('https://api.bunny.net') || endpoint.auth!=='accesskey' || endpoint.origin || endpoint.json ||
        endpoint.graphql || endpoint.emptyPost || endpoint.responseFormat || endpoint.awsOperation || endpoint.awsNextToken ||
        endpoint.ociGrouping || endpoint.mistralUsage || endpoint.window!==(stats?'previous_utc_day_inclusive':undefined) ||
        endpoint.pageParameter!==(inventory?'page':undefined)) throw new ProviderError('invalid_manifest')
    bunnyUrl(endpoint.path,asOf)
    let used=false
    return {async get(page) {
      if (used) throw new ProviderError('upstream_error')
      used=true
      const url=bunnyUrl(endpoint.path,asOf,page)
      return (await fetchProviderJson(url,()=>({method:'GET',headers:{AccessKey:credentials.apiKey,accept:'application/json'}}),fetcher,deadline,'accesskey')).payload
    }}
  }
  if (manifest.id === 'supabase') {
    const origin = 'https://api.supabase.com'
    const path = supabaseReadPath(endpoint.path,credentials.projectId)
    if (!path || !manifest.allowedOrigins.includes(origin) || endpoint.auth !== 'bearer' || endpoint.origin || endpoint.window ||
      endpoint.json || endpoint.graphql || endpoint.emptyPost || endpoint.responseFormat || endpoint.awsOperation || endpoint.awsNextToken ||
      endpoint.ociGrouping || endpoint.mistralUsage || endpoint.pageParameter) throw new ProviderError('invalid_manifest')
    let used = false
    return {async get(cursor) {
      if (cursor !== undefined) throw new ProviderError('unsupported_cursor')
      if (used) throw new ProviderError('upstream_error')
      used = true
      return (await fetchProviderJson(new URL(path,origin),() => ({method:'GET',
        headers:{authorization:'Bearer '+credentials.apiKey,accept:'application/json'}}),fetcher,deadline,'bearer')).payload
    }}
  }
  if (manifest.id === 'fal') {
    const scope = credentials.falReportScope ?? 'account'
    const endpoints = endpoint.path === falRoutes.modelAnalytics ? credentials.falModelEndpoints : credentials.falServerlessEndpoints
    const url = falReportUrl(endpoint.path,scope,asOf,endpoints)
    const pages = falPageBudget(endpoint.path)
    if (!manifest.allowedOrigins.includes(url.origin) || endpoint.auth !== 'key' || endpoint.origin || endpoint.window ||
        endpoint.json || endpoint.graphql || endpoint.emptyPost || endpoint.responseFormat || endpoint.awsOperation || endpoint.awsNextToken ||
        endpoint.ociGrouping || endpoint.mistralUsage || endpoint.pageParameter !== (pages>1?'cursor':undefined)) throw new ProviderError('invalid_manifest')
    let remaining = pages
    const csv = endpoint.path === falRoutes.invoice || endpoint.path === falRoutes.estimate
    return {async get(cursor) {
      const requestUrl = new URL(url)
      if (cursor !== undefined) {
        if (pages===1 || !falCursor(cursor)) throw new ProviderError('unsupported_cursor')
        requestUrl.searchParams.set('cursor',cursor)
      }
      if (remaining--<=0) throw new ProviderError('upstream_error')
      const response = await fetchProviderJson(requestUrl,()=>({method:'GET',headers:{authorization:'Key '+credentials.apiKey,
        accept:csv?'text/csv':'application/json'}}),fetcher,deadline,'key',csv?'csv':undefined)
      if (csv) return {...object(response.payload),scope}
      const selected = url.searchParams.getAll('endpoint_id')
      return selected.length ? {...object(response.payload),selectedEndpoints:selected} : response.payload
    }}
  }
  if (manifest.id === 'cloudinary' || endpoint.auth === 'cloudinary') {
    const environment=credentials.cloudName!==undefined
    const origin=cloudinaryOrigins[(credentials.apiRegion ?? 'us') as keyof typeof cloudinaryOrigins]
    const history=endpoint.window==='previous_utc_day_date'
    if (manifest.id!=='cloudinary' || endpoint.auth!=='cloudinary' || !manifest.allowedOrigins.includes(origin) ||
        (environment ? endpoint.path!==cloudinaryAdminPath : ![cloudinaryBillingPath,cloudinaryPreviousYearPath].includes(endpoint.path)) ||
        (endpoint.window!==undefined && !(environment && history)) || endpoint.graphql || endpoint.json || endpoint.origin ||
        endpoint.emptyPost || endpoint.responseFormat || endpoint.pageParameter || endpoint.awsOperation || endpoint.awsNextToken ||
        endpoint.ociGrouping || endpoint.mistralUsage) throw new ProviderError('invalid_manifest')
    let used=false
    return {async get(cursor) {
      if (cursor!==undefined) throw new ProviderError('unsupported_cursor')
      if (used) throw new ProviderError('upstream_error')
      used=true
      const url=new URL(environment ? '/v1_1/'+credentials.cloudName+'/usage' : '/v1_1/provisioning/accounts/'+credentials.provisioningAccountId+'/billing_usage',origin)
      if (history) url.pathname+='/'+previousUtcDay(instant(asOf,true)).periodStart.slice(0,10)
      if (!environment) {
        url.searchParams.set('include_prodenv_breakdown','true')
        const year=Number(instant(asOf,true).slice(0,4))
        url.searchParams.set('year',String(endpoint.path===cloudinaryPreviousYearPath ? year-1 : year))
      }
      const {payload,headers}=await fetchProviderJson(url,()=>({method:'GET',headers:{accept:'application/json',
        authorization:'Basic '+btoa(credentials.keyId+':'+credentials.apiKey)}}),fetcher,deadline,'cloudinary')
      if (!environment) return payload
      return {usage:payload,limit:headers.get('x-featureratelimit-limit'),remaining:headers.get('x-featureratelimit-remaining'),reset:headers.get('x-featureratelimit-reset')}
    }}
  }
  if (manifest.id === 'wasabi' || endpoint.auth === 'wasabi-stats') {
    const origin = 'https://stats.wasabisys.com'
    const accountPath = '/v1/standalone/utilizations?pageNum=0&pageSize=100'
    const bucketPath = '/v1/standalone/utilizations/bucket?pageNum=0&pageSize=100'
    const buckets = endpoint.path === bucketPath
    if (manifest.id !== 'wasabi' || endpoint.auth !== 'wasabi-stats' || !manifest.allowedOrigins.includes(origin) ||
        (!buckets && endpoint.path !== accountPath) || endpoint.origin || endpoint.json || endpoint.graphql || endpoint.emptyPost ||
        endpoint.awsOperation || endpoint.awsNextToken || endpoint.ociGrouping || endpoint.mistralUsage || endpoint.responseFormat ||
        endpoint.window !== 'previous_utc_day_from_to_boundary_dates' || endpoint.pageParameter !== (buckets ? 'pageNum' : undefined)) {
      throw new ProviderError('invalid_manifest')
    }
    if (!asOf) throw new ProviderError('invalid_timestamp')
    const {periodStart,periodEnd} = previousUtcDay(asOf)
    const pageLimit = buckets ? 4 : 1
    let remaining = Math.min(pageLimit,manifest.jobs[0]!.maxRequests)
    return {async get(page) {
      if (page !== undefined && (!buckets || typeof page !== 'number' || !Number.isInteger(page) || page < 0 || page >= pageLimit)) {
        throw new ProviderError('unsupported_cursor')
      }
      if (remaining-- <= 0) throw new ProviderError('upstream_error')
      const url = new URL(endpoint.path,origin)
      if (page !== undefined) url.searchParams.set('pageNum',String(page))
      url.searchParams.set('from',periodStart.slice(0,10))
      url.searchParams.set('to',periodEnd.slice(0,10))
      const headers = {accept:'application/json',authorization:credentials.accessKeyId + ':' + credentials.secretAccessKey}
      return (await fetchProviderJson(url,() => ({method:'GET',headers}),fetcher,deadline,'wasabi-stats')).payload
    }}
  }
  if (manifest.id === 'aircloud') {
    const origin = 'https://plane.aircloud.dev'
    const maxPages = aircloudPageBudgets.get(endpoint.path)
    const usage = endpoint.path === aircloudRoutes.usage
    const chargeback = endpoint.path === aircloudRoutes.chargeback
    if (!manifest.allowedOrigins.includes(origin) || !Object.values(aircloudRoutes).some(path=>path===endpoint.path) ||
        endpoint.auth !== 'bearer' || endpoint.origin || endpoint.graphql || endpoint.json || endpoint.emptyPost ||
        endpoint.awsOperation || endpoint.awsNextToken || endpoint.ociGrouping || endpoint.mistralUsage || endpoint.responseFormat ||
        endpoint.window !== (usage ? 'previous_utc_day_from_underscore_to' : undefined) ||
        endpoint.pageParameter !== (maxPages ? 'offset' : undefined)) throw new ProviderError('invalid_manifest')
    let remaining = maxPages ?? 1
    return {async get(offset) {
      const url = new URL(endpoint.path.replace('{billingAccountUuid}',credentials.billingAccountUuid!.toLowerCase()),origin)
      if (maxPages) {
        const n = offset ?? 0
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n % aircloudPageSize ||
            n >= maxPages * aircloudPageSize) throw new ProviderError('unsupported_cursor')
        url.searchParams.set('offset',String(n))
      } else if (offset !== undefined) throw new ProviderError('unsupported_cursor')
      if (usage) {
        if (!asOf) throw new ProviderError('invalid_timestamp')
        const period = previousUtcDay(asOf)
        url.searchParams.set('from_',period.periodStart)
        url.searchParams.set('to',period.periodEnd)
      }
      if (remaining-- <= 0) throw new ProviderError('upstream_error')
      if (chargeback) {
        if (!asOf) throw new ProviderError('invalid_timestamp')
        // The export is scoped to the key's organization. Its billing account must match this connection.
        const accountId = credentials.billingAccountUuid!.toLowerCase()
        const balanceUrl = new URL(aircloudRoutes.balance.replace('{billingAccountUuid}',accountId),origin)
        const authorization = 'Bearer '+credentials.apiKey
        const balance = await fetchProviderJson(balanceUrl,()=>({method:'GET',headers:{authorization,accept:'application/json'}}),fetcher,deadline,'bearer')
        const returned = object(object(balance.payload).balance).account_id
        if (typeof returned !== 'string' || returned.toLowerCase() !== accountId) throw new ProviderError('invalid_response')
        const period = previousUtcDay(asOf)
        url.searchParams.set('since',period.periodStart.slice(0,10))
        url.searchParams.set('until',period.periodEnd.slice(0,10))
        return (await fetchProviderJson(url,()=>({method:'GET',headers:{authorization,accept:'text/csv'}}),fetcher,deadline,'bearer','csv')).payload
      }
      return (await fetchProviderJson(url,()=>({method:'GET',headers:{accept:'application/json',authorization:'Bearer '+credentials.apiKey}}),
        fetcher,deadline,'bearer')).payload
    }}
  }
  if (manifest.id === 'matmul_cloud') {
    const origin='https://api.matmul.cloud'
    const ledger=endpoint.path==='/v1/billing/ledger'
    if (!manifest.allowedOrigins.includes(origin) || endpoint.auth!=='bearer' ||
        (!ledger && !['/v1/billing/','/v1/instances/','/v1/offers/'].includes(endpoint.path)) ||
        endpoint.origin || endpoint.json || endpoint.graphql || endpoint.emptyPost || endpoint.pageParameter || endpoint.responseFormat ||
        endpoint.awsOperation || endpoint.awsNextToken || endpoint.ociGrouping || endpoint.window || endpoint.mistralUsage) {
      throw new ProviderError('invalid_manifest')
    }
    let remaining=ledger ? 8 : 1
    return {async get(before) {
      const url=new URL(endpoint.path,origin)
      if(ledger) url.searchParams.set('limit','200')
      if(before!==undefined) {
        if(!ledger || typeof before!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(before)) {
          throw new ProviderError('unsupported_cursor')
        }
        url.searchParams.set('before',before)
      }
      if(remaining--<=0) throw new ProviderError('upstream_error')
      const response=await fetchProviderJson(url,()=>({method:'GET',headers:{accept:'application/json',
        authorization:'Bearer '+credentials.apiKey!}}),fetcher,deadline,'bearer')
      return response.payload
    }}
  }
  if (manifest.id === 'mistral' || endpoint.mistralUsage !== undefined) {
    const origin = mistralOrigin
    const query = endpoint.path === '/v1/admin/usage/query'
    const spending = endpoint.path === '/v1/admin/spending-limits'
    const prices = endpoint.path === '/v1/admin/usage'
    if (manifest.id !== 'mistral' || endpoint.auth !== 'x-api-key' || !manifest.allowedOrigins.includes(origin) ||
        endpoint.origin || endpoint.json || endpoint.graphql || endpoint.emptyPost || endpoint.pageParameter || endpoint.responseFormat ||
        endpoint.awsOperation || endpoint.awsNextToken || endpoint.ociGrouping || endpoint.window ||
        (query ? !['total','detail'].includes(endpoint.mistralUsage ?? '') : endpoint.mistralUsage !== undefined) ||
        (!query && !spending && !prices && !['/v1/admin/spend-limit','/v1/admin/rate-limit'].includes(endpoint.path))) {
      throw new ProviderError('invalid_manifest')
    }
    if ((query || prices) && !asOf) throw new ProviderError('invalid_timestamp')
    let remaining = spending || endpoint.mistralUsage === 'detail' ? mistralMaxPages : 1
    return {async get(page) {
      const url = new URL(endpoint.path,origin)
      const headers:Record<string,string> = {accept:'application/json','x-api-key':credentials.apiKey!}
      let body:string|undefined
      if (spending) {
        const n = page ?? 1
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > mistralMaxPages) throw new ProviderError('unsupported_cursor')
        url.searchParams.set('page',String(n))
        url.searchParams.set('page_size',String(mistralPageSize))
      } else if (query) {
        const offset = page ?? 0
        const detail = endpoint.mistralUsage === 'detail'
        if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset >= mistralMaxPages * mistralPageSize ||
            offset % mistralPageSize || (!detail && offset !== 0)) throw new ProviderError('unsupported_cursor')
        headers['content-type'] = 'application/json'
        body = JSON.stringify(mistralUsageQuery(asOf!,detail,offset))
      } else {
        if (page !== undefined) throw new ProviderError('unsupported_cursor')
        if (prices) {
          const start = previousUtcMonth(asOf!).periodStart
          url.searchParams.set('month',String(Number(start.slice(5,7))))
          url.searchParams.set('year',start.slice(0,4))
        }
      }
      if (remaining-- <= 0) throw new ProviderError('upstream_error')
      const response = await fetchProviderJson(url,() => ({method:query ? 'POST' : 'GET',headers,body}),fetcher,deadline,'x-api-key')
      if (response.status !== 200) throw new ProviderError('invalid_response')
      return response.payload
    }}
  }
  if (endpoint.ociGrouping !== undefined && (manifest.id !== 'oci' || endpoint.auth !== 'oci-usage')) {
    throw new ProviderError('invalid_manifest')
  }
  if (endpoint.awsNextToken !== undefined && (manifest.id !== 'aws' || endpoint.auth !== 'aws-freetier' ||
      endpoint.awsOperation !== 'GetFreeTierUsage')) throw new ProviderError('invalid_manifest')
  if (endpoint.emptyPost && (manifest.id !== 'nanogpt' || endpoint.path !== '/api/check-balance' || endpoint.auth !== 'x-api-key' ||
    endpoint.json || endpoint.graphql || endpoint.window || endpoint.pageParameter || endpoint.responseFormat || endpoint.awsOperation)) {
    throw new ProviderError('invalid_manifest')
  }
  if (manifest.id === 'heroku' || endpoint.auth === 'heroku') {
    const origin = 'https://api.heroku.com'
    if (manifest.id !== 'heroku' || endpoint.auth !== 'heroku' || !manifest.allowedOrigins.includes(origin) ||
        !['/account/invoices','/account/credits'].includes(endpoint.path) || endpoint.origin || endpoint.json ||
        endpoint.graphql || endpoint.window || endpoint.pageParameter || endpoint.responseFormat || endpoint.awsOperation) {
      throw new ProviderError('invalid_manifest')
    }
    const field = endpoint.path === '/account/invoices' ? 'number' : 'id'
    const url = new URL(endpoint.path,origin)
    let nextRange: string | null = null
    let remaining = manifest.jobs[0]!.maxRequests
    return {async get(page) {
      if (page !== undefined && (typeof page !== 'string' || page !== nextRange)) throw new ProviderError('unsupported_cursor')
      if (remaining-- <= 0) throw new ProviderError('upstream_error')
      nextRange = null
      const headers = {accept:'application/vnd.heroku+json; version=3',authorization:'Bearer ' + credentials.apiKey,
        range:page ?? field + ' ..; max=200;'}
      const result = await fetchProviderJson(url,() => ({method:'GET',headers}),fetcher,deadline,'heroku')
      const range = result.headers.get('next-range')
      if (result.status === 206) {
        if (!range?.startsWith(field + ' ') || !range.includes('..') || range.length > 256 ||
            !/^[a-z\d .,;=()\[\]"'-]+$/i.test(range)) {
          throw new ProviderError('invalid_response')
        }
        nextRange = range
      } else if (result.status !== 200 || range !== null) throw new ProviderError('invalid_response')
      return {rows:result.payload,nextRange}
    }}
  }
  if (endpoint.auth === 'oci-usage' || manifest.id === 'oci') {
    if (manifest.id !== 'oci' || endpoint.auth !== 'oci-usage' || endpoint.path !== ociUsagePath || endpoint.origin ||
        endpoint.json || endpoint.graphql || endpoint.window || endpoint.pageParameter || endpoint.responseFormat || endpoint.awsOperation) {
      throw new ProviderError('invalid_manifest')
    }
    if (!asOf) throw new ProviderError('invalid_timestamp')
    return createOciUsageReader(credentials,manifest.allowedOrigins,asOf,manifest.jobs[0]!.maxRequests,
      (url,init) => fetchProviderJson(url,() => init,fetcher,deadline,endpoint.auth),endpoint.ociGrouping)
  }
  if (endpoint.auth === 'atlas-billing' || manifest.id === 'mongodb_atlas') {
    if (endpoint.auth !== 'atlas-billing' || endpoint.path !== atlasPendingInvoicePath || endpoint.origin || endpoint.json ||
      endpoint.graphql || endpoint.window || endpoint.pageParameter || endpoint.responseFormat || endpoint.awsOperation) {
      throw new ProviderError('invalid_manifest')
    }
    const reader = createMongoAtlasBillingReader(manifest,credentials,fetcher,deadline)
    return {async get(page?: number) {
      if (page !== undefined) throw new ProviderError('unsupported_cursor')
      return reader.pending()
    }}
  }
  if (manifest.id==='telnyx'||endpoint.telnyxRead) {
    if(manifest.id!=='telnyx'||!manifest.allowedOrigins.includes(telnyxOrigin)||endpoint.auth!=='bearer'||endpoint.origin||
      endpoint.window||endpoint.pageParameter||endpoint.responseFormat||endpoint.graphql||endpoint.json||endpoint.emptyPost) {
      throw new ProviderError('invalid_manifest')
    }
    const url=telnyxUrl(endpoint.path,endpoint.telnyxRead,asOf)
    return {get:async page=>{
      if(page!==undefined)throw new ProviderError('unsupported_cursor')
      return (await fetchProviderJson(url,()=>({method:'GET',headers:{accept:'application/json',authorization:'Bearer '+credentials.apiKey}}),
        fetcher,deadline,'bearer')).payload
    }}
  }
  if ((manifest.id === 'clickhouse_cloud' && endpoint.auth !== 'clickhouse-cloud') ||
      (manifest.id === 'datadog' && endpoint.auth !== 'datadog') ||
      (manifest.id === 'elastic_cloud' && endpoint.auth !== 'elastic-api-key')) throw new ProviderError('invalid_manifest')
  const connectionOrigin = manifest.id === 'posthog' ? 'https://' + credentials.region + '.posthog.com' :
    manifest.id === 'datadog' ? 'https://api.' + credentials.site :
      siteScoped.has(manifest.id) ? 'https://' + credentials.site : undefined
  const origin = endpoint.origin ?? connectionOrigin ?? manifest.allowedOrigins[0]
  if (connectionOrigin && origin !== connectionOrigin) throw new ProviderError('invalid_manifest')
  if (!origin || !manifest.allowedOrigins.includes(origin) || !endpoint.path.startsWith('/') || /[\\#]/.test(endpoint.path)) {
    throw new ProviderError('invalid_manifest')
  }
  if (endpoint.emptyPost && origin !== 'https://api.nano-gpt.com') throw new ProviderError('invalid_manifest')
  const monthlyPath = endpoint.window === 'previous_utc_month_path' || endpoint.window === 'current_utc_month_path'
  if (monthlyPath && !asOf) throw new ProviderError('invalid_timestamp')
  const yearMonth = monthlyPath ? (endpoint.window === 'previous_utc_month_path' ? previousUtcMonth(asOf!).periodStart : asOf!).slice(0,7) : ''
  const path = endpoint.path
    .replace('{yearMonth}',yearMonth)
    .replace('{organization}', credentials.organization ?? '')
    .replace('{organizationId}', credentials.organizationId ?? '')
    .replace('{organizationUuid}', credentials.organizationUuid ?? '')
    .replace('{serverId}', credentials.serverId ?? '')
    .replace('{projectId}', credentials.projectId ?? '')
    .replace('{cloudName}', credentials.cloudName ?? '')
    .replace('{databaseId}', credentials.databaseId ?? '')
    .replace('{accountId}', credentials.accountId ?? '')
    .replace('{accountUuid}', credentials.accountUuid ?? '')
    .replace('{billingAccountUuid}', credentials.billingAccountUuid ?? '')
    .replace('{clusterId}', credentials.clusterId ?? '')
    .replace('{accountSid}', credentials.accountSid ?? '')
    .replace('{authId}', credentials.authId ?? '')
    .replace('{keyId}', credentials.keyId ?? '')
    .replace('{vcs}', credentials.vcs ?? '')
  const url = new URL(path, origin)
  if (endpoint.window && !monthlyPath) {
    if (!asOf) throw new ProviderError('invalid_timestamp')
    const {periodStart, periodEnd} = endpoint.window === 'previous_pacific_day_from_to' ? previousPacificDay(asOf) : previousUtcDay(asOf)
    if (endpoint.window === 'previous_utc_day_unix') {
      url.searchParams.set('start_time',String(Date.parse(periodStart) / 1000))
      url.searchParams.set('end_time',String(Date.parse(periodEnd) / 1000))
    } else if (endpoint.window === 'previous_utc_day_start_end') {
      url.searchParams.set('start',periodStart)
      url.searchParams.set('end',periodEnd)
    } else if (endpoint.window === 'previous_utc_day_start_end_time_camel') {
      url.searchParams.set('startTime',periodStart)
      url.searchParams.set('endTime',periodEnd)
    } else if (endpoint.window === 'previous_utc_day_start_end_time_unix_camel') {
      url.searchParams.set('startTime',String(Date.parse(periodStart) / 1_000))
      url.searchParams.set('endTime',String(Date.parse(periodEnd) / 1_000))
    } else if (endpoint.window === 'previous_utc_day_from_underscore_to') {
      url.searchParams.set('from_',periodStart)
      url.searchParams.set('to',periodEnd)
    } else if (endpoint.window === 'previous_utc_day_parts') {
      const day = new Date(periodStart)
      url.searchParams.set('year',String(day.getUTCFullYear()))
      url.searchParams.set('month',String(day.getUTCMonth() + 1))
      url.searchParams.set('day',String(day.getUTCDate()))
    } else if (endpoint.window === 'previous_utc_day_from_to' || endpoint.window === 'previous_pacific_day_from_to') {
      url.searchParams.set('from',periodStart)
      url.searchParams.set('to',periodEnd)
    } else if (endpoint.window === 'previous_utc_day_dates_from_to') {
      const date = periodStart.slice(0,10)
      url.searchParams.set('from',date)
      url.searchParams.set('to',date)
    } else if (endpoint.window === 'previous_utc_day_from_to_boundary_dates') {
      url.searchParams.set('from',periodStart.slice(0,10))
      url.searchParams.set('to',periodEnd.slice(0,10))
    } else if (endpoint.window === 'previous_utc_day_inclusive_dates_from_to') {
      const date = periodStart.slice(0,10)
      url.searchParams.set('from_date',date)
      url.searchParams.set('to_date',date)
    } else if (endpoint.window === 'previous_utc_day_start_end_snake_dates' || endpoint.window === 'previous_utc_day_padded_start_end_dates') {
      const padded = endpoint.window === 'previous_utc_day_padded_start_end_dates'
      const startDate = padded ? new Date(Date.parse(periodStart) - 86_400_000).toISOString() : periodStart
      const endDate = padded ? new Date(Date.parse(periodEnd) + 86_400_000).toISOString() : periodEnd
      url.searchParams.set('start_date',startDate.slice(0,10))
      url.searchParams.set('end_date',endDate.slice(0,10))
    } else if (endpoint.window === 'previous_utc_day_venice_history') {
      url.searchParams.set('startTimestamp',periodStart)
      url.searchParams.set('endTimestamp',periodEnd)
    } else if (endpoint.window === 'previous_utc_day_date') {
      url.searchParams.set('date',periodStart.slice(0,10))
    } else if (endpoint.window === 'previous_utc_day_twilio' || endpoint.window === 'previous_utc_day_sendgrid') {
      const twilio = endpoint.window === 'previous_utc_day_twilio'
      url.searchParams.set(twilio ? 'StartDate' : 'start_date',periodStart.slice(0,10))
      url.searchParams.set(twilio ? 'EndDate' : 'end_date',periodStart.slice(0,10))
    } else if (endpoint.window === 'previous_utc_month_start_end_time') {
      const month = previousUtcMonth(asOf)
      url.searchParams.set('start_time',month.periodStart)
      url.searchParams.set('end_time',month.periodEnd)
    } else if (endpoint.window === 'previous_utc_month_novita_bill' || endpoint.window === 'previous_utc_month_novita_transactions') {
      const month = previousUtcMonth(asOf)
      const transactions = endpoint.window === 'previous_utc_month_novita_transactions'
      url.searchParams.set(transactions ? 'transactionTimeStart' : 'startTime',String(Date.parse(month.periodStart) / 1000))
      url.searchParams.set(transactions ? 'transactionTimeEnd' : 'endTime',String(Date.parse(month.periodEnd) / 1000 - 1))
    } else if (endpoint.window === 'previous_utc_month_invoice_dates') {
      const month = previousUtcMonth(asOf)
      url.searchParams.set('dateFrom',month.periodStart)
      url.searchParams.set('dateTo',new Date(Date.parse(month.periodEnd) - 1).toISOString())
    } else if (endpoint.window === 'previous_month_billing_dates') {
      const month = previousUtcMonth(asOf)
      url.searchParams.set('billing_start_date',month.periodStart.slice(0,10))
      url.searchParams.set('billing_end_date',new Date(Date.parse(month.periodEnd) - 1).toISOString().slice(0,10))
    } else if (endpoint.window === 'previous_utc_day_mailersend') {
      url.searchParams.set('date_from',periodStart)
      url.searchParams.set('date_to',new Date(Date.parse(periodEnd) - 1000).toISOString())
    } else if (endpoint.window === 'previous_utc_day_brevo') {
      url.searchParams.set('startDate',periodStart.slice(0,10))
      url.searchParams.set('endDate',periodStart.slice(0,10))
    } else if (endpoint.window === 'recent_utc_hour_since_until') {
      url.searchParams.set('since',new Date(Date.parse(asOf) - 3_600_000).toISOString())
      url.searchParams.set('until',asOf)
    } else if (endpoint.window === 'previous_utc_day_inclusive') {
      url.searchParams.set('dateFrom',periodStart)
      url.searchParams.set('dateTo',new Date(Date.parse(periodEnd) - 1).toISOString())
    } else if (endpoint.window === 'previous_utc_day_start_end_date') {
      url.searchParams.set('startDate',periodStart)
      url.searchParams.set('endDate',new Date(Date.parse(periodEnd) - 1).toISOString())
    } else if (endpoint.window === 'previous_utc_month_parts') {
      const month = new Date(previousUtcMonth(asOf).periodStart)
      url.searchParams.set('month',String(month.getUTCMonth() + 1))
      url.searchParams.set('year',String(month.getUTCFullYear()))
    } else if (endpoint.window === 'current_utc_billing_month') {
      url.searchParams.set('billing_period',asOf.slice(0,7))
    } else if (endpoint.window === 'previous_day_usage_month') {
      url.searchParams.set('period',periodStart.slice(0,7) + '-01')
    } else if (endpoint.window === 'previous_day_unit_reference') {
      url.searchParams.set('unit_reference',new Date(Date.parse(periodEnd) - 1_000).toISOString().replace('.000Z','Z'))
    } else if (endpoint.window === 'previous_est_day_dates') {
      const {date} = previousEstDay(asOf)
      url.searchParams.set('fromdate',date)
      url.searchParams.set('todate',date)
    } else {
      url.searchParams.set('starting_at',periodStart)
      url.searchParams.set('ending_at',periodEnd)
    }
  }
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new ProviderError('invalid_manifest')
  const graphql = endpoint.graphql
  const railwayService = manifest.id === 'railway' && graphql?.operationName === 'WorkspaceServiceUsage'
  if (manifest.id === 'railway') {
    if (!graphql || !Object.hasOwn(railwayOperations,graphql.operationName)) throw new ProviderError('invalid_manifest')
    const expected = railwayOperations[graphql.operationName as keyof typeof railwayOperations]
    if (url.href !== 'https://backboard.railway.com/graphql/v2' || endpoint.path !== '/graphql/v2' || endpoint.auth !== 'bearer' ||
        endpoint.origin || endpoint.json || endpoint.emptyPost || endpoint.responseFormat || endpoint.window ||
        graphql.query !== expected.query || graphql.variables.join(',') !== expected.variables.join(',') ||
        endpoint.pageParameter !== (railwayService ? 'cursor' : undefined)) throw new ProviderError('invalid_manifest')
  }
  let body: string | undefined
  let graphqlVariables: Record<string,string | undefined> | undefined
  if (graphql) {
    if (!/^query\s+/.test(graphql.query) || endpoint.responseFormat !== undefined) throw new ProviderError('invalid_manifest')
    const window = asOf ? previousUtcDay(asOf) : undefined
    const values = {
      workspaceId: credentials.workspaceId,
      accountId: credentials.accountId,
      dayFrom: window?.periodStart.slice(0,10),
      dayTo: window?.periodEnd.slice(0,10),
      timeFrom: window?.periodStart,
      timeTo: window?.periodEnd
    }
    graphqlVariables = Object.fromEntries(graphql.variables.map(name => {
      if (values[name] === undefined) throw new ProviderError('invalid_manifest')
      return [name, values[name]]
    }))
    body = JSON.stringify({query:graphql.query,operationName:graphql.operationName,variables:graphqlVariables})
  }
  if (endpoint.json) {
    if (graphql || !asOf || endpoint.auth === 'aws-freetier' || endpoint.responseFormat) throw new ProviderError('invalid_manifest')
    body = JSON.stringify(endpoint.json(asOf))
  }
  if (manifest.id === 'mailgun' || endpoint.auth === 'mailgun') {
    const australia=origin===mailgunOrigins.au
    const cap=endpoint.path===mailgunPaths.cap
    const subaccounts=origin===mailgunOrigins.us && endpoint.path===mailgunPaths.subaccounts
    const report=endpoint.path===mailgunPaths.event?'event':!australia&&endpoint.path===mailgunPaths.usage?'usage':undefined
    if(manifest.id!=='mailgun'||endpoint.auth!=='mailgun'||!Object.values<string>(mailgunOrigins).includes(origin)||
        (australia&&!credentials.australiaApiKey)||endpoint.window||endpoint.pageParameter||endpoint.emptyPost||
        endpoint.graphql||endpoint.responseFormat||
        (cap||subaccounts?body!==undefined:!asOf||!report||
          !mailgunReportGroups(report,australia).some(group=>JSON.stringify(mailgunReportRequest(asOf,group))===body))) {
      throw new ProviderError('invalid_manifest')
    }
  }
  const cursorOnly = endpoint.pageParameter === 'cursor_only'
  if (manifest.id === 'elevenlabs' || endpoint.auth === 'xi-api-key') {
    const subscription=endpoint.path===elevenlabsPaths.subscription
    const views=endpoint.path===elevenlabsPaths.cost?['workspace','product'] as const:
      endpoint.path===elevenlabsPaths.credits?['credits'] as const:[]
    if (manifest.id!=='elevenlabs' || endpoint.auth!=='xi-api-key' || origin!=='https://api.elevenlabs.io' ||
        endpoint.origin || endpoint.window || endpoint.pageParameter || endpoint.responseFormat || endpoint.graphql ||
        endpoint.awsOperation || endpoint.awsNextToken || endpoint.emptyPost || url.pathname!==endpoint.path || url.search ||
        (subscription ? body!==undefined : !asOf || !views.some(view=>body===JSON.stringify(elevenlabsUsageRequest(view,asOf))))) {
      throw new ProviderError('invalid_manifest')
    }
  }
  if (manifest.id === 'brightdata') {
    const exported = endpoint.path === '/costs/export/json'
    const get = ['/status','/customer/balance','/trials/free_tier','/pricing_plans','/billing/autorecharge'].includes(endpoint.path)
    if (origin !== 'https://api.brightdata.com' || endpoint.auth !== 'bearer' || endpoint.origin || endpoint.window ||
        endpoint.graphql || endpoint.emptyPost || endpoint.responseFormat || endpoint.pageParameter || url.pathname !== endpoint.path ||
        url.search || (!exported && !get) || (get && body !== undefined) || (exported && (!asOf ||
        !brightDataCostViews.some(([view])=>body === JSON.stringify(brightDataExport(view,asOf)))))) throw new ProviderError('invalid_manifest')
  }
  const betterstackDimension = endpoint.pageParameter === 'betterstack_dimension'
  if (betterstackDimension || manifest.id === 'betterstack') {
    const overview = endpoint.path === '/api/v2/usage'
    const pricing = endpoint.path === '/api/v2/pricing'
    const logs = endpoint.path === '/api/v2/usage/logs?dimension=volume&resolution=day'
    if (manifest.id !== 'betterstack' || origin !== 'https://betterstack.com' || endpoint.auth !== 'bearer' ||
        body !== undefined || endpoint.responseFormat || (!overview && !pricing && !logs) ||
        endpoint.window !== (pricing ? undefined : 'previous_utc_day_dates_from_to') ||
        (endpoint.pageParameter !== undefined && (!overview || !betterstackDimension))) throw new ProviderError('invalid_manifest')
  }
  const atlasCloudPage = manifest.id === 'atlas_cloud' && endpoint.pageParameter === 'page'
  if (manifest.id === 'atlas_cloud') {
    if (/^(?:mgmt-|ak_)/.test(credentials.apiKey ?? '')) throw new ProviderError('invalid_credentials')
    const balance = endpoint.path === '/public/v1/balance'
    const grouped = /^\/public\/v1\/model-(?:costs|usage)\?scope=account&group_by\[\]=model&group_by\[\]=api_key$/.test(endpoint.path)
    const total = /^\/public\/v1\/model-(?:costs|usage)\?scope=account$/.test(endpoint.path)
    if (origin !== 'https://api.atlascloud.ai' || endpoint.auth !== 'bearer' || body !== undefined || endpoint.responseFormat ||
        (balance ? endpoint.window !== undefined || endpoint.pageParameter !== undefined :
          (!grouped && !total) || endpoint.window !== 'previous_utc_day_start_end_snake_dates' ||
          endpoint.pageParameter !== (grouped ? 'page' : undefined))) throw new ProviderError('invalid_manifest')
  }
  if (cursorOnly && (manifest.id !== 'venice' || origin !== 'https://api.venice.ai' ||
      url.pathname !== '/api/v1/billing/usage-history' || endpoint.window !== 'previous_utc_day_venice_history')) {
    throw new ProviderError('invalid_manifest')
  }
  let remaining = manifest.jobs[0]!.maxRequests
  return {
    async get(page?: number | string): Promise<unknown> {
      let requestUrl = url
      let requestBody = body
      if (page !== undefined && railwayService && graphql) {
        if (!isRailwayProjectCursor(page)) throw new ProviderError('unsupported_cursor')
        requestBody = JSON.stringify({query:graphql.query,operationName:graphql.operationName,variables:{...graphqlVariables,after:page}})
      } else if (page !== undefined && betterstackDimension) {
        const match = typeof page === 'string' && /^([a-z0-9][a-z0-9_-]{0,95})\/([a-z0-9][a-z0-9_-]{0,95})$/.exec(page)
        if (!match) throw new ProviderError('unsupported_cursor')
        requestUrl = new URL(url)
        requestUrl.pathname = '/api/v2/usage/' + match[1]!
        requestUrl.searchParams.set('dimension',match[2]!)
        requestUrl.searchParams.set('resolution','day')
      } else if (page !== undefined) {
        const parameter = endpoint.pageParameter
        const numbered = (parameter === 'page' || parameter === 'pageNo' || parameter === 'offset') && typeof page === 'number' &&
          Number.isSafeInteger(page) && page >= (parameter === 'offset' ? 0 : 1)
        const opaque = (parameter === 'cursor' || atlasCloudPage) && typeof page === 'string' && /^[\x21-\x7e]{1,2048}$/.test(page)
        const historyCursor = cursorOnly && typeof page === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(page)
        if (!parameter || (atlasCloudPage && !opaque) || (!numbered && !opaque && !historyCursor)) throw new ProviderError('unsupported_cursor')
        requestUrl = new URL(url)
        if (cursorOnly) requestUrl.search = ''
        requestUrl.searchParams.set(cursorOnly ? 'cursor' : parameter, String(page))
      }
      if (remaining-- <= 0) throw new ProviderError('upstream_error')
      const headers: Record<string,string> = { accept:endpoint.responseFormat === 'jsonl' ? 'application/jsonl' : 'application/json' }
      if (endpoint.auth === 'xi-api-key') headers['xi-api-key'] = credentials.apiKey!
      else if (endpoint.auth === 'mailgun') headers.authorization = 'Basic ' + btoa('api:' +
        (origin===mailgunOrigins.au?credentials.australiaApiKey:credentials.apiKey))
      else if (endpoint.auth === 'postmark-account') {
        if (manifest.id !== 'postmark' || requestUrl.origin !== 'https://api.postmarkapp.com' ||
            !/^\/servers(?:\/[1-9]\d{0,18})?$/.test(requestUrl.pathname) || body !== undefined) throw new ProviderError('invalid_manifest')
        headers['x-postmark-account-token'] = credentials.accountToken!
      }
      else if (endpoint.auth === 'postmark') headers['x-postmark-server-token'] = credentials.apiKey!
      else if (endpoint.auth === 'key') headers.authorization = 'Key ' + credentials.apiKey
      else if (endpoint.auth === 'accesskey' || endpoint.auth === 'x-auth-token') headers[endpoint.auth] = credentials.apiKey!
      else if (endpoint.auth === 'brevo') headers['api-key'] = credentials.apiKey!
      else if (endpoint.auth === 'x-api-key') headers['x-api-key'] = credentials.apiKey!
      else if (endpoint.auth === 'qdrant') headers.authorization = 'apikey ' + credentials.apiKey
      else if (endpoint.auth === 'x-lsw-auth') {
        if (manifest.id !== 'leaseweb' || requestUrl.origin !== 'https://api.leaseweb.com' ||
          requestUrl.pathname !== '/invoices/v1/invoices' || body !== undefined) throw new ProviderError('invalid_manifest')
        headers['x-lsw-auth'] = credentials.apiKey!
      }
      else if (endpoint.auth === 'hyperstack') {
        const path = requestUrl.pathname + requestUrl.search
        if (manifest.id !== 'hyperstack' || requestUrl.origin !== 'https://infrahub-api.nexgencloud.com' ||
          !['/v1/billing/billing/last-day-cost','/v1/billing/billing/usage','/v1/billing/billing/usage?deleted=true',
            '/v1/billing/user-credit/credit'].includes(path) || body !== undefined) throw new ProviderError('invalid_manifest')
        headers.api_key = credentials.apiKey!
      }
      else if (endpoint.auth === 'account-query-key') throw new ProviderError('invalid_manifest')
      else if (endpoint.auth === 'fastly') {
        if (manifest.id !== 'fastly' || requestUrl.origin !== 'https://api.fastly.com' ||
          requestUrl.pathname !== '/billing/v3/invoices' || body !== undefined) throw new ProviderError('invalid_manifest')
        headers['fastly-key'] = credentials.apiKey!
      }
      else if (endpoint.auth === 'clickhouse-cloud') {
        const [,version,scope,organization,route,...suffix] = requestUrl.pathname.split('/')
        if (manifest.id !== 'clickhouse_cloud' || requestUrl.origin !== clickHouseOrigin || version !== 'v1' ||
          scope !== 'organizations' || organization?.toLowerCase() !== credentials.organizationId?.toLowerCase() ||
          !['usageCost','inferenceUsageCost','creditBalances'].includes(route ?? '') || suffix.length ||
          body !== undefined) throw new ProviderError('invalid_manifest')
        headers.authorization = 'Basic ' + btoa(credentials.keyId + ':' + credentials.apiKey)
      }
      else if (endpoint.auth === 'datadog') {
        if (manifest.id !== 'datadog' || body !== undefined ||
          !/^\/api\/v2\/usage\/(?:historical_cost|estimated_cost|projected_cost)$/.test(requestUrl.pathname)) {
          throw new ProviderError('invalid_manifest')
        }
        headers.authorization = 'Bearer ' + credentials.apiKey
      }
      else if (endpoint.auth === 'elastic-api-key') {
        const organization = credentials.organizationId
        const v1 = '/api/v1/billing/organization/' + organization
        const instances = '/api/v2/billing/organizations/' + organization + '/costs/instances'
        if (manifest.id !== 'elastic_cloud' || requestUrl.origin !== elasticCloudOrigin || body !== undefined ||
          ![v1 + '/history',v1 + '/line_items',instances].includes(requestUrl.pathname)) throw new ProviderError('invalid_manifest')
        headers.authorization = 'ApiKey ' + credentials.apiKey
      }
      else if (endpoint.auth === 'aivenv1') {
        if (manifest.id !== 'aiven' || requestUrl.origin !== 'https://api.aiven.io' ||
          !requestUrl.pathname.startsWith('/v1/organization/') || body !== undefined) throw new ProviderError('invalid_manifest')
        headers.authorization = 'aivenv1 ' + credentials.apiKey
      }
      else if (endpoint.auth === 'github') {
        headers.authorization = 'Bearer ' + credentials.apiKey
        headers.accept = 'application/vnd.github+json'
        headers['user-agent'] = 'FinOpsDeck'
        headers['x-github-api-version'] = '2026-03-10'
      } else if (endpoint.auth === 'anthropic') {
        headers['x-api-key'] = credentials.apiKey!
        headers['anthropic-version'] = '2026-10-21'
        headers['anthropic-beta'] = 'analytics-usage-cost-2026-08-24'
      } else if (endpoint.auth === 'anthropic-legacy') {
        if (manifest.id !== 'anthropic') throw new ProviderError('invalid_manifest')
        headers['x-api-key'] = credentials.apiKey!
        headers['anthropic-version'] = '2023-06-01'
      } else if (endpoint.auth === 'basic') {
        const username = credentials.email ?? credentials.username ?? credentials.keyId ?? credentials.authId
        if (!username || username.includes(':')) throw new ProviderError('invalid_credentials')
        headers.authorization = 'Basic ' + btoa(username + ':' + credentials.apiKey)
      }
      else if (endpoint.auth !== 'aws-freetier') headers.authorization = 'Bearer ' + credentials.apiKey
      if (body !== undefined || manifest.id === 'novita') headers['content-type'] = 'application/json'
      const result = await fetchProviderJson(requestUrl,() => endpoint.auth === 'aws-freetier'
        ? awsAccountPlanRequest(requestUrl, credentials, undefined, endpoint.awsOperation, endpoint.awsNextToken)
        : {method:requestBody === undefined && !endpoint.emptyPost ? 'GET' : 'POST',body:requestBody,headers},fetcher,deadline,endpoint.auth,endpoint.responseFormat)
      return result.payload
    }
  }
}
