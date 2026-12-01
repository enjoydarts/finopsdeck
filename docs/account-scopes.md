# Account and resource coverage

FinOpsDeck uses account, organization, workspace or project permissions as defined by each provider. The connection guide shows the credential and scope required for the broadest supported collection. A provider can return distinct account totals and resource observations in the same collection. Both retain their original scope.

## Automatic resource discovery

| Provider | Scope and inventory | Credential details |
| --- | --- | --- |
| Cloudflare | All discoverable D1 databases and account analytics and billing | Account ID and an account token. The inventory, billing and analytics routes require their own read permissions. [D1 inventory](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/list/) |
| Upstash | All Redis databases visible to the Developer API key | Account email and a read-only Developer API key. The connection discovers database IDs. This integration covers Redis. [Redis inventory](https://upstash.com/docs/devops/developer-api/redis/list_databases) |
| Neon | All projects visible in the selected organization | Organization ID and an organization-wide Neon API key. Dated consumption depends on plan and permissions. [Project inventory](https://neon.com/docs/reference/api/projects/list-projects) |
| Supabase | Projects in every organization and scope the token can read | Use a fine-grained personal access token with organization and organization-project discovery, disk and usage scopes. A restricted creator-only fallback is reported as partial. [Audit](audits/supabase.md) |
| Sentry | Organization statistics across accessible projects, plus individual statistics for every discoverable project | Select the organization and optional API region. Use an integration token with Organization Read. The aggregate and per-project statistics have overlapping scopes. [Sentry audit](audits/sentry.md) |
| GitLab.com | Visible top-level group and personal namespaces, with project compute usage reported under each namespace | Use a personal access token with `read_api`. The connection can discover all visible top-level namespaces. Some data requires ownership or a paid plan. [GitLab.com audit](audits/gitlab.md) |
| Hetzner Cloud | Supported inventory families in the project tied to the token, including servers, load balancers, volumes, images and IP addresses | Hetzner assigns tokens to projects. Connect each project with its own read token. List prices use the project owner's currency and tax context. [Hetzner Cloud audit](audits/hetzner.md) |
| Hostinger | Subscriptions, VPS and GPU inventory, and the Reach orders visible to the token | The token inherits the user's permission. Reach profiles can share one order, so quotas are read once for that order. [Hostinger audit](audits/hostinger.md) |
| Qdrant Cloud | All discoverable clusters and the account's monthly billing data | Account UUID and a management key. Cluster and payment reports have separate read permissions. [Cloud API contract](https://github.com/qdrant/qdrant-cloud-public-api) |
| Turso | All visible databases, per-instance metering, organization usage, plan allowances and invoice amounts due | Organization slug and a read-only Platform API token. Use `read` for database usage and `org:read` for organization data. Group-scoped tokens have limited visibility. [Audit](audits/turso.md) |
| Postmark | All servers visible to an owner account token, with statistics per server | New connections use the account token. Existing server-token connections keep their single-server view and can be replaced by an account-level connection. [List servers](https://postmarkapp.com/developer/api/servers-api#list-servers) |

## Provider-defined report scopes

- Algolia's usage credentials apply to one application. A separate connection is required for each application. [Algolia Usage API](https://www.algolia.com/doc/rest-api/usage)
- Cloudinary's Provisioning API reports the account's current and closed credit cycles with product-environment breakdowns for eligible Enterprise accounts. Its Admin API reports usage and historical snapshots for one product environment. [Audit](audits/cloudinary.md)
- fal.ai reads the workspace selected by the API key. An organization-root connection can explicitly request organization usage and FOCUS. Pooled invoice exports can overlap across connections. [Audit](audits/fal.md)
- Wasabi Standalone Stats reads the account and the independently authorized bucket scope. When both responses identify an account, their account numbers must match. [Audit](audits/wasabi.md)
- Twilio identifies the parent via a native account read and avoids summing overlapping parent and child reports. An organization OAuth connection reads estimates across a full Billing Group independently. [Audit](audits/twilio.md)
- A Twilio parent account connection includes its subaccounts in aggregate daily usage. The balance is shared. [Twilio usage records](https://www.twilio.com/docs/usage/api/usage-record)
- The Vercel Enterprise FOCUS report is scoped to an organization and includes its team charges and organization charges. [Vercel billing charges](https://vercel.com/docs/rest-api/billing/list-focus-billing-charges)
- Mailjet statistics use the connected API key. Additional API keys require separate connections. The US Mailgun routes cover the US reporting scope. [Mailjet statistics](https://dev.mailjet.com/docs/email-api/statistics/key-performance-stats) · [Mailgun API](https://documentation.mailgun.com/docs/mailgun/api-reference/)

See the [provider matrix](provider-matrix.md) for every integration's report, documented credentials, historical availability and verification.
