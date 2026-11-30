# Implementation status

## Available in this build

- SvelteKit on Cloudflare Workers and local Wrangler preview, with D1, Cron, and Queues.
- Single-administrator setup, passkey enrollment and sign-in, access-key recovery, rate limiting, and AES-GCM provider credential storage.
- Concept C branding, responsive navigation, and system/light/dark theme selection.
- Locale negotiation, persistence, ten translated locales, independent time zone and display currency settings, and translation CI.
- Synthetic local workflow, provider catalog and connection forms, current observations and recent history, scheduled and manual collection, connection-failure, balance, quota, and budget alerts, and optional Slack and Discord delivery.
- Thirty-five external provider adapters with 594 distinct metric definitions and fixture tests. Thirty providers support dated import. See the [provider matrix](docs/provider-matrix.md) for endpoints, access, and historical coverage.
- The cost and quota models, capability-aware connection pages, and resource detail start with the [provider data contracts](docs/decisions/0004-provider-data-contracts.md). The first normalized cost mappings cover Cloudflare, OpenRouter, and Upstash. The legacy observations, alerts, allocations, and API remain available during migration.
- Effective-dated project cost attribution with exact basis-point assignments, per-observation currency and period, and an unallocated remainder. On-demand ECB reference rates provide dated display equivalents and optional manual entries cover additional pairs. Costs, REST, and MCP share a current-month usage forecast for Anthropic's complete UTC daily charges.
- Read-only REST with a generated OpenAPI contract, and 11 Streamable HTTP MCP tools. Settings access tokens expire and can be revoked. An optional Workers KV binding enables OAuth with preregistered clients, PKCE, and administrator consent. JSON and CSV observation exports.
- DigitalOcean outbound OAuth and read-only Accounts MCP collection with fixture-tested consent state, data schema, and refresh handling.
- A configurable per-instance Queue reservation limit and authenticated diagnostics for the budget and collection backlog.

## Remaining release work

- Broader live verification against external provider accounts and the 50-provider release target remain open. Cloudflare Billing Read, GraphQL Analytics, and D1 inventory have individual live checks in the [provider matrix](docs/provider-matrix.md).
- Passkey testing on physical authenticators, live DigitalOcean OAuth and MCP collection, and OAuth interoperability with hosted MCP clients. A Chrome virtual authenticator covers passkey enrollment and login. The local OAuth fixture covers consent, code exchange, refresh, revocation, and a read-only MCP call.
- Broader pricing and forecasting, additional notification channels, and live webhook delivery verification.
- Hosted load testing on Cloudflare Free and verification of one-click provisioning. A [local load test](docs/operations.md#local-capacity-check) covered the main read views with one year of synthetic history. A pre-upgrade D1 export restored to isolated SQLite, passed integrity and foreign-key checks, and retained the administrator hash and the encrypted synthetic credential. A restore to a new hosted database still needs a rehearsal.
- Connection and settings mutations are available in the application. Equivalent authenticated REST mutations remain open.

The synthetic fixture contains a small predefined observation set. All other adapters use the documented official read interfaces.
