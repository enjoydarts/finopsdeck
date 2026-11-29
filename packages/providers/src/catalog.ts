import type { Capability, CredentialField, Manifest, MetricKind, Unit, ConnectionDefinition } from '../../plugin-sdk/src/types.ts'
import { validateManifests } from '../../plugin-sdk/src/validation.ts'

const apiKey: CredentialField = {id:'apiKey', kind:'secret', labelKey:'apiKey', required:true}
const databaseFields: readonly CredentialField[] = [
  {id:'databaseId', kind:'text', labelKey:'databaseId', required:true},
  {id:'email', kind:'text', labelKey:'email', required:true}, apiKey
]
type Metric = readonly [string, Unit, MetricKind]
interface Definition {
  id: string
  name: string
  category: string
  docsUrl: string
  capabilities: Capability[]
  origin?: string
  auth: ConnectionDefinition['kind']
  risk: ConnectionDefinition['risk']
  scopes?: string[]
  fields?: readonly CredentialField[]
  metrics: Metric[]
}
function manifest(def: Definition): Manifest {
  const synthetic = def.auth === 'manual'
  const fields = def.fields ?? (synthetic ? [] : [apiKey])
  return {
    id:def.id, name:def.name, version:'1.0.0', sdkVersion:'1', category:def.category, docsUrl:def.docsUrl,
    verification:'fixture_tested', synthetic, capabilities:def.capabilities, allowedOrigins:def.origin ? [def.origin] : [], fields,
    connections:[{id:def.auth, kind:def.auth, recommended:true, fields, scopes:def.scopes ?? [], docsUrl:def.docsUrl, risk:def.risk}],
    jobs:[{id:'snapshot', intervalSeconds:3600, minIntervalSeconds:300, maxRequests:synthetic ? 0 : 1, capabilities:def.capabilities}],
    metrics:def.metrics.map(([key,unit,kind]) => ({id:def.id + '.' + key,unit,kind}))
  }
}

export const providerCatalog: readonly Manifest[] = [
  manifest({
    id:'fixture', name:'Synthetic fixture', category:'testing', docsUrl:'',
    capabilities:['balance'], auth:'manual', risk:'read_only', metrics:[['sample_balance','money','balance']]
  }),
  manifest({
    id:'cloudflare', name:'Cloudflare', category:'cloud', docsUrl:'https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/get/',
    origin:'https://api.cloudflare.com', capabilities:['usage'], auth:'api_token', risk:'read_only', scopes:['D1 Metadata Read'],
    fields:[{id:'accountId', kind:'text', labelKey:'accountId', required:true},
      {id:'databaseId', kind:'text', labelKey:'databaseId', required:true}, apiKey],
    metrics:[['d1_storage','bytes','gauge']]
  }),
  manifest({
    id:'openai', name:'OpenAI', category:'ai', docsUrl:'https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs',
    origin:'https://api.openai.com', capabilities:['cost'], auth:'api_key', risk:'broad',
    metrics:[['daily_cost','money','cost']]
  }),
  manifest({
    id:'anthropic', name:'Anthropic', category:'ai', docsUrl:'https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api',
    origin:'https://api.anthropic.com', capabilities:['cost','usage'], auth:'api_key', risk:'broad',
    metrics:[['daily_cost','money','cost'],['daily_requests','requests','period_total']]
  }),
  manifest({
    id:'twilio', name:'Twilio', category:'communication', docsUrl:'https://help.twilio.com/articles/360025294494-Check-Your-Twilio-Account-Balance',
    origin:'https://api.twilio.com', capabilities:['balance'], auth:'basic', risk:'broad',
    fields:[{id:'accountSid',kind:'text',labelKey:'accountSid',required:true},apiKey],
    metrics:[['account_balance','money','balance']]
  }),
  manifest({
    id:'sendgrid', name:'Twilio SendGrid', category:'email', docsUrl:'https://www.twilio.com/docs/sendgrid/api-reference/users-api/retrieve-your-credit-balance',
    origin:'https://api.sendgrid.com', capabilities:['usage','quota'], auth:'api_key', risk:'read_only', scopes:['user.credits.read'],
    metrics:[['emails_used','emails','period_total'],['email_limit','emails','limit'],['emails_remaining','emails','gauge']]
  }),
  manifest({
    id:'deepseek', name:'DeepSeek', category:'ai', docsUrl:'https://api-docs.deepseek.com/api/get-user-balance/',
    origin:'https://api.deepseek.com', capabilities:['balance'], auth:'api_key', risk:'broad',
    metrics:[['total_balance','money','balance'], ['granted_balance','money','balance'], ['topped_up_balance','money','balance']]
  }),
  manifest({
    id:'openrouter', name:'OpenRouter', category:'ai', docsUrl:'https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits',
    origin:'https://openrouter.ai', capabilities:['usage','balance'], auth:'api_key', risk:'broad',
    metrics:[['credits_purchased','money','counter'], ['credits_used','money','counter'], ['remaining_credits','money','balance']]
  }),
  manifest({
    id:'resend', name:'Resend', category:'email', docsUrl:'https://resend.com/docs/api-reference/usage/retrieve-usage',
    origin:'https://api.resend.com', capabilities:['usage','quota'], auth:'api_key', risk:'broad',
    metrics:[['daily_emails','emails','gauge'], ['daily_limit','emails','limit'], ['monthly_emails','emails','period_total'], ['monthly_limit','emails','limit']]
  }),
  manifest({
    id:'upstash', name:'Upstash', category:'database', docsUrl:'https://upstash.com/docs/devops/developer-api/redis/get_database_stats',
    origin:'https://api.upstash.com', capabilities:['usage'], auth:'basic', risk:'read_only', fields:databaseFields, scopes:['Read Only'],
    metrics:[['daily_commands','commands','period_total'], ['daily_reads','requests','period_total'], ['daily_writes','requests','period_total']]
  }),
  manifest({
    id:'digitalocean', name:'DigitalOcean', category:'cloud', docsUrl:'https://docs.digitalocean.com/platform/billing/reference/api/',
    origin:'https://api.digitalocean.com', capabilities:['cost','balance'], auth:'api_token', risk:'read_only', scopes:['billing:read'],
    metrics:[['account_balance','money','balance'], ['month_to_date_usage','money','cost']]
  }),
  manifest({
    id:'elevenlabs', name:'ElevenLabs', category:'ai', docsUrl:'https://elevenlabs.io/docs/api-reference/user/subscription/get',
    origin:'https://api.elevenlabs.io', capabilities:['usage','quota'], auth:'api_key', risk:'read_only', scopes:['user_read'],
    metrics:[['characters_used','characters','period_total'], ['character_limit','characters','limit']]
  })
]
validateManifests(providerCatalog)
export function findProvider(id: string): Manifest | undefined {
  return providerCatalog.find(provider => provider.id === id)
}
