import { aivenConnectionGuide } from '../aiven/guide.ts'
import type { ConnectionGuide } from './provider-registration.ts'
import { expansionGuides } from '../expansion/ui.ts'
import { clickHouseCloudConnectionGuide } from '../clickhouse_cloud/guide.ts'
import { datadogConnectionGuide } from '../datadog/connection-guide.ts'
import { elasticCloudConnectionGuide } from '../elastic_cloud/guide.ts'
import { mongodbAtlasConnectionGuide } from '../mongodb_atlas/connection-guide.ts'
import { posthogConnectionGuide } from '../posthog/connection-guide.ts'

export const githubPersonalConnectionGuide: ConnectionGuide = {
  url:'https://github.com/settings/personal-access-tokens/new?name=FinOpsDeck%20personal%20billing&plan=read',
  steps:[
    ['open','GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens'],
    ['choose','Generate new token → Resource owner → your GitHub account'],
    ['assign','Account permissions → Plan → Read-only'],
    ['choose','Generate token'],
    ['copy','Fine-grained personal access token','apiKey'],
    ['copy','github.com/<username>','username']
  ]
}

export const vercelTeamConnectionGuide: ConnectionGuide = {
  url:'https://vercel.com/docs/rest-api/getting-started#create-a-scoped-access-token',
  steps:[
    ['open','Vercel → Account Settings → Tokens'],
    ['choose','Create Token → Scope → your Vercel team'],
    ['copy','Team-scoped access token','apiKey'],
    ['copy','Team Settings → General → Team ID','teamId']
  ]
}

export const mistralStandardConnectionGuide: ConnectionGuide = {
  url:'https://docs.mistral.ai/admin/identity-access/api-keys',
  steps:[
    ['open','Mistral Studio → API keys'],
    ['choose','Create new key → Workspace'],
    ['copy','Standard API key','apiKey']
  ]
}

// Screen names use the provider's terminology. The setup page localizes the instructions around them.
export const connectionGuides: ReadonlyMap<string, ConnectionGuide> = new Map<string, ConnectionGuide>([
  ...expansionGuides,
  ['aiven',aivenConnectionGuide],
  ['clickhouse_cloud',clickHouseCloudConnectionGuide],
  ['datadog',datadogConnectionGuide],
  ['elastic_cloud',elasticCloudConnectionGuide],
  ['mongodb_atlas',mongodbAtlasConnectionGuide],
  ['posthog',posthogConnectionGuide],
  ['aws', {
    url: 'https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys_update.html',
    steps: [
      ['open', 'AWS IAM → Policies → Create policy → JSON'],
      ['policy', JSON.stringify({
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: ['freetier:GetAccountPlanState','freetier:GetFreeTierUsage'], Resource: '*' }]
      }, null, 2)],
      ['choose', 'Next → Policy name: FinOpsDeckRead → Create policy'],
      ['open', 'IAM → Users → Create user'],
      ['choose', 'Set permissions → Attach policies directly → FinOpsDeckRead → Create user'],
      ['open', 'IAM → Users → Security credentials → Access keys'],
      ['choose', 'Create access key → Third-party service → Create access key'],
      ['copy', 'Access key ID', 'accessKeyId'],
      ['copy', 'Secret access key', 'secretAccessKey'],
      ['copy', 'STS SessionToken', 'sessionToken']
    ]
  }],
  ['oci', {
    url: 'https://docs.oracle.com/en-us/iaas/Content/API/Concepts/apisigningkey.htm',
    steps: [
      ['open', 'OCI Console → Identity & Security → Domains → select your domain → Groups'],
      ['choose', 'Select or create a group for billing access → Add the OCI user who owns the API key'],
      ['open', 'OCI Console → Identity & Security → Policies → Create Policy'],
      ['choose', 'Compartment → Tenancy root'],
      ['choose', 'Policy Builder → Show manual editor'],
      ['policy', 'Allow group <group_name> to read usage-report in tenancy'],
      ['choose', 'Review and Create → Submit'],
      ['open', 'Profile → My profile → API Keys → Add API Key'],
      ['choose', 'Generate API Key Pair → Download Private Key → Add'],
      ['copy', 'Configuration File Preview → tenancy', 'tenancyOcid'],
      ['copy', 'Configuration File Preview → user', 'userOcid'],
      ['copy', 'Configuration File Preview → fingerprint', 'fingerprint'],
      ['copy', 'OCI Console → Governance & Administration → Tenancy Details → Home Region', 'region'],
      ['copy', 'Private key PEM file', 'privateKey']
    ]
  }],
  ['cloudflare', {
    url: 'https://developers.cloudflare.com/fundamentals/api/get-started/create-token/',
    steps: [
      ['open', 'Cloudflare → Manage Account → API Tokens'],
      ['choose', 'Create Token → Custom Token → Get started'],
      ['assign', 'Account → D1 Metadata → Read'],
      ['assign', 'Account → Account Analytics → Read'],
      ['assign', 'Account → Billing → Read'],
      ['choose', 'Account Resources → Include → Specific account'],
      ['choose', 'Continue to summary → Create Token'],
      ['copy', 'API token', 'apiKey'],
      ['copy', 'Account home → Account ID', 'accountId']
    ]
  }],
  ['vercel', {
    url: 'https://vercel.com/docs/rest-api/getting-started#create-a-scoped-access-token',
    steps: [
      ['open', 'Vercel → Account Settings → Tokens'],
      ['choose', 'Create → Token Name → Scope → Expiration → Create'],
      ['copy', 'Access Token', 'apiKey'],
      ['copy', 'Enterprise organization settings → Organization ID', 'organizationId']
    ]
  }],
  ['sentry', {
    url: 'https://docs.sentry.io/api/guides/create-auth-token/',
    steps: [
      ['open', 'Sentry → Organization Settings → Custom Integrations'],
      ['choose', 'Create New Integration → Internal Integration → Next'],
      ['assign', 'Permissions → Organization → Read (org:read)'],
      ['choose', 'Save Changes'],
      ['copy', 'Tokens', 'apiKey'],
      ['copy', 'Organization Settings → Organization Slug', 'organization'],
      ['copy', 'Organization Settings → Data Location (us / de)', 'apiRegion']
    ]
  }],
  ['supabase', {
    url: 'https://supabase.com/docs/guides/platform/personal-access-tokens',
    steps: [
      ['open', 'Supabase → Account → Access Tokens'],
      ['choose', 'Generate new token'],
      ['assign', 'Organizations Read (organizations_read)'],
      ['assign', 'Organization Projects Read (organization_projects_read)'],
      ['assign', 'Projects Read (projects_read)'],
      ['assign', 'Disk Config Read (infra_disk_config_read)'],
      ['assign', 'Analytics Usage Read (analytics_usage_read)'],
      ['assign', 'Infrastructure Add-ons Read (infra_add_ons_read)'],
      ['assign', 'Organization Admin Read (organization_admin_read)'],
      ['choose', 'Generate token'],
      ['copy', 'Fine-grained personal access token', 'apiKey']
    ]
  }],
  ['neon', {
    url: 'https://neon.com/docs/manage/api-keys',
    steps: [
      ['open', 'Neon Console → Account settings → API keys'],
      ['choose', 'Generate new API key'],
      ['copy', 'Personal API key', 'apiKey'],
      ['copy', 'Organization Settings → Organization ID', 'organizationId']
    ]
  }],
  ['github', {
    url: 'https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token',
    steps: [
      ['open', 'GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens'],
      ['choose', 'Generate new token → Resource owner → Organization'],
      ['assign', 'Organization permissions → Administration → Read-only'],
      ['choose', 'Generate token'],
      ['copy', 'Fine-grained personal access token', 'apiKey'],
      ['copy', 'github.com/<organization>', 'organization']
    ]
  }],
  ['brevo', {
    url: 'https://developers.brevo.com/docs/api-key-authentication',
    steps: [
      ['open', 'Brevo → Settings → SMTP & API → API Keys & MCP'],
      ['choose', 'Generate API key → Verify → Name → Access: Restricted'],
      ['assign', 'Transactional email → Read'],
      ['assign', 'Account → Read'],
      ['copy', 'API key', 'apiKey'],
      ['choose', 'I’ve saved my key']
    ]
  }],
  ['mailgun', {
    url: 'https://documentation.mailgun.com/docs/mailgun/user-manual/api-key-mgmt/rbac-mgmt',
    steps: [
      ['open', 'Mailgun → Account Settings → API keys'],
      ['choose', 'Create key → Analyst (custom cap and subaccounts) or Developer (metrics POST)'],
      ['copy', 'US/EU account API key', 'apiKey'],
      ['copy', 'AU account API key (optional, contract only)', 'australiaApiKey']
    ]
  }],
  ['openai', {
    url: 'https://developers.openai.com/cookbook/examples/completions_usage_api',
    steps: [
      ['open', 'OpenAI API Platform → Organization Settings → Admin API keys'],
      ['choose', 'Create new Admin API key'],
      ['copy', 'Organization Admin API key', 'apiKey']
    ]
  }],
  ['anthropic', {
    url: 'https://platform.claude.com/docs/en/manage-claude/usage-cost-api#authentication',
    steps: [
      ['open', 'Claude Console → API keys'],
      ['choose', 'Create key → Scope → Organization'],
      ['copy', 'API key', 'apiKey']
    ]
  }],
  ['twilio', {
    url: 'https://www.twilio.com/docs/usage/billing/usage-api-guide',
    steps: [
      ['open', 'Twilio Console → Settings → Organization settings → Organization API access'],
      ['choose', 'Create OAuth application → Client credentials'],
      ['assign', 'twilio/billing-insights/usage/read'],
      ['copy', 'Client ID', 'clientId'],
      ['copy', 'Client Secret', 'clientSecret'],
      ['open', 'Twilio Console → Billing Dashboard → Overview → Billing Groups'],
      ['copy', 'Billing Group ID (billing_group_...)', 'billingGroupId'],
      ['open', 'Twilio Console → Account Info'],
      ['copy', 'Account SID (AC...)', 'accountSid'],
      ['copy', 'Auth Token', 'apiKey']
    ]
  }],
  ['sendgrid', {
    url: 'https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys',
    steps: [
      ['open', 'SendGrid → Settings → API Keys'],
      ['choose', 'Create API Key → Custom Access'],
      ['assign', 'user.credits.read'],
      ['assign', 'user.account.read, stats.global.read'],
      ['assign', 'subusers.read, subusers.stats.read, subusers.credits.read'],
      ['choose', 'Create & View'],
      ['copy', 'API key', 'apiKey'],
      ['copy', 'global | eu', 'region']
    ]
  }],
  ['deepseek', {
    url: 'https://api-docs.deepseek.com/',
    steps: [
      ['open', 'DeepSeek Platform → API keys'],
      ['choose', 'Create new API key'],
      ['copy', 'API key', 'apiKey']
    ]
  }],
  ['openrouter', {
    url: 'https://openrouter.ai/docs/guides/overview/auth/management-api-keys',
    steps: [
      ['open', 'OpenRouter → Management API keys'],
      ['choose', 'Create New Key → Organization → Read only → Expiration'],
      ['copy', 'Management API key', 'apiKey']
    ]
  }],
  ['resend', {
    url: 'https://resend.com/changelog/new-api-key-permissions',
    steps: [
      ['open', 'Resend Dashboard → API Keys'],
      ['choose', 'Create API Key → Full access'],
      ['copy', 'API key', 'apiKey']
    ]
  }],
  ['upstash', {
    url: 'https://upstash.com/docs/devops/developer-api/introduction',
    steps: [
      ['open', 'Upstash Console → Account → Developer API'],
      ['choose', 'Create API Key → Read Only → Submit'],
      ['copy', 'Developer API key', 'apiKey'],
      ['copy', 'Account → Email', 'email']
    ]
  }],
  ['digitalocean', {
    url: 'https://docs.digitalocean.com/reference/api/create-personal-access-token/',
    steps: [
      ['open', 'DigitalOcean → Team → API → Personal access tokens'],
      ['choose', 'Generate New Token → Custom Scopes'],
      ['assign', 'billing:read'],
      ['choose', 'Generate Token'],
      ['copy', 'Personal access token', 'apiKey']
    ]
  }],
  ['elevenlabs', {
    url: 'https://elevenlabs.io/docs/overview/administration/workspaces/api-keys',
    steps: [
      ['open', 'ElevenLabs → Developers → API Keys'],
      ['choose', 'Restricted API key'],
      ['assign', 'user_read · workspace_analytics_full_read'],
      ['copy', 'API key', 'apiKey']
    ]
  }],
  ['mailersend', {
    url: 'https://www.mailersend.com/help/managing-api-tokens',
    steps: [
      ['open', 'MailerSend → Developer Tools → API tokens'],
      ['assign', 'Custom access → Analytics → Read; Domains → Read'],
      ['choose', 'Create new token → Expiration → Generate token'],
      ['copy', 'API token', 'apiKey']
    ]
  }],
  ['moonshot', {
    url: 'https://platform.kimi.ai/docs/admin-api/overview',
    steps: [
      ['open', 'Kimi API Platform → Organization → Organization Verification'],
      ['choose', 'Admin API Keys → Create Admin API Key'],
      ['assign', 'billing:read + org:read'],
      ['copy', 'Admin API Key', 'apiKey'],
      ['copy', 'global / china', 'region'],
      ['policy', 'API Keys → Create API Key']
    ]
  }],
  ['turso', {
    url: 'https://docs.turso.tech/cli/auth/api-tokens/mint',
    steps: [
      ['run', 'turso auth login'],
      ['run', 'turso auth api-tokens mint finopsdeck --org <organization-slug> --scope read --scope org:read'],
      ['copy', 'Platform API token', 'apiKey'],
      ['copy', 'Turso Dashboard → Organization slug', 'organization']
    ]
  }],
  ['cloudinary', {
    url: 'https://cloudinary.com/documentation/provisioning_api',
    steps: [
      ['open', 'Cloudinary Console → Settings → Account Management Keys / Product environment → API Keys'],
      ['copy', 'Account ID', 'provisioningAccountId'],
      ['copy', 'Cloud name', 'cloudName'],
      ['copy', 'API Key', 'keyId'],
      ['copy', 'API Secret', 'apiKey'],
      ['copy', 'Admin API: us / eu / ap', 'apiRegion']
    ]
  }],
  ['postmark', {
    url: 'https://postmarkapp.com/support/article/1008-what-are-the-account-and-server-api-tokens',
    steps: [
      ['open', 'Postmark → Account → API Tokens'],
      ['copy', 'Account API token', 'accountToken']
    ]
  }],
  ['fal', {
    url: 'https://fal.ai/docs/documentation/model-apis/authentication/key-based#permissions',
    steps: [
      ['open', 'fal Dashboard → Keys'],
      ['choose', 'BILLING'],
      ['assign', 'billing:usage:read'],
      ['assign', 'auth:keys:read + account:users:read'],
      ['copy', 'Account key (key ID and secret)', 'apiKey'],
      ['copy', 'FOCUS API: account / organization', 'falReportScope'],
      ['copy', 'Model API endpoint IDs', 'falModelEndpoints'],
      ['copy', 'Serverless endpoint IDs', 'falServerlessEndpoints']
    ]
  }],
  ['hetzner', {
    url: 'https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/',
    steps: [
      ['open', 'Hetzner Console → Project → Security → API tokens'],
      ['choose', 'Generate API token → Read → Generate API token'],
      ['copy', 'API token', 'apiKey']
    ]
  }],
  ['bunny', {
    url: 'https://bunny.net/docs/account/api-keys',
    steps: [
      ['open', 'bunny.net Dashboard → Account → API Key'],
      ['copy', 'Account API Key', 'apiKey']
    ]
  }],
  ['scaleway', {
    url: 'https://www.scaleway.com/en/docs/iam/credentials/create-api-keys/',
    steps: [
      ['open', 'Scaleway Console → IAM & API keys → API keys'],
      ['choose', 'Generate API key → IAM application'],
      ['assign', 'Organization → BillingReadOnly'],
      ['choose', 'Generate API key'],
      ['copy', 'Secret key', 'apiKey'],
      ['copy', 'Organization ID', 'organizationUuid']
    ]
  }],
  ['railway', {
    url: 'https://docs.railway.com/integrations/api',
    steps: [
      ['open', 'Railway → Account Settings → Tokens'],
      ['choose', 'Create token → select the workspace'],
      ['copy', 'Workspace token', 'apiKey'],
      ['copy', 'Workspace Settings → Workspace ID', 'workspaceId']
    ]
  }],
  ['algolia', {
    url: 'https://www.algolia.com/doc/rest-api/usage',
    steps: [
      ['open', 'Algolia Dashboard → Application → API Keys → Usage API Key'],
      ['copy', 'Usage API Key (Premium / Enterprise add-on)', 'apiKey'],
      ['choose', 'API Keys → All API Keys → New API Key'],
      ['assign', 'listIndexes'],
      ['copy', 'Search API key with listIndexes', 'indexApiKey'],
      ['copy', 'Application ID', 'applicationId']
    ]
  }],
  ['mailjet', {
    url: 'https://dev.mailjet.com/docs/email-api/email-api-overview/authentication',
    steps: [
      ['open', 'Mailjet → Account settings → API Key Management (Primary and Subaccounts)'],
      ['copy', 'API Key', 'keyId'],
      ['copy', 'Secret Key saved at creation', 'apiKey'],
      ['copy', 'Data region: eu (default) / us', 'apiRegion']
    ]
  }],
  ['grafana', {
    url: 'https://grafana.com/docs/grafana-cloud/platform/security-and-account-management/security-and-access/authentication-and-permissions/access-policies/create-access-policies/',
    steps: [
      ['open', 'Grafana Cloud Portal → Organization → Security → Access Policies'],
      ['choose', 'Create access policy'],
      ['choose', 'Realm → Organization (all stacks)'],
      ['assign', 'org-billing-info:read'],
      ['choose', 'Add token'],
      ['copy', 'Access Policy token', 'apiKey'],
      ['copy', 'Organization slug', 'organization']
    ]
  }],
  ['betterstack', {
    url: 'https://betterstack.com/docs/uptime/api/getting-started-with-uptime-api/',
    steps: [
      ['open', 'Better Stack → API tokens → Global tokens → Global API tokens'],
      ['choose', 'Read-only Global API token'],
      ['copy', 'Global API token', 'apiKey']
    ]
  }],
  ['mistral', {
    url: 'https://docs.mistral.ai/admin/admin-api/authentication',
    steps: [
      ['open', 'Mistral Admin Panel → Enterprise → API keys'],
      ['choose', 'Create key → Organization'],
      ['copy', 'Admin API key', 'apiKey']
    ]
  }],
  ['qdrant', {
    url: 'https://qdrant.tech/documentation/cloud-automation/cloud-api/',
    steps: [
      ['open', 'Qdrant Cloud → Access Management → Cloud Management Keys'],
      ['choose', 'Create key'],
      ['assign', 'read:clusters'],
      ['assign', 'read:payment_information'],
      ['copy', 'Cloud Management Key', 'apiKey'],
      ['copy', 'Cloud account UUID', 'accountUuid']
    ]
  }]
]);
