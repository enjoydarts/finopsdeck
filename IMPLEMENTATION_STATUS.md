# Implementation status

## Available in this build

- SvelteKit on Cloudflare Workers and local Wrangler preview, with D1, Cron, and Queues.
- Single-administrator setup, passkey enrollment and sign-in, access-key recovery, rate limiting, and AES-GCM provider credential storage.
- Concept C branding, responsive navigation, and system/light/dark theme selection.
- Locale negotiation, persistence, ten translated locales, independent time zone and display currency settings, and translation CI.
- Synthetic local workflow, provider catalog and connection forms, current observations and recent history, scheduled and manual collection, connection-failure, balance, quota, and budget alerts, and optional Slack and Discord delivery.
- Twenty-six external Provider adapters with 53 distinct metric IDs and fixture tests. See the [provider matrix](docs/provider-matrix.md) for the scope and limitations of each adapter.
- Effective-dated project cost attribution with exact basis-point assignments, per-observation currency and period, and an unallocated remainder. On-demand ECB reference rates provide dated display equivalents and optional manual entries cover additional pairs. Costs, REST, and MCP share a current-month usage forecast for Anthropic's complete UTC daily charges.
- Read-only REST and stateless Streamable HTTP MCP with expiring, revocable tokens. JSON and CSV observation exports.
- DigitalOcean outbound OAuth and read-only Accounts MCP collection with fixture-tested consent state, data schema, and refresh handling.

## Remaining release work

- Live verification against external provider accounts. No external provider is marked live verified. The 50 Provider and 100 metric targets remain open.
- Passkey testing on physical authenticators, live DigitalOcean OAuth and MCP collection, and inbound MCP OAuth consent and client interoperability.
- Broader pricing and forecasting, additional notification channels, and live webhook delivery verification.
- Full load testing on Cloudflare Free, verification of one-click provisioning, and a complete restore rehearsal.

The synthetic fixture contains a small predefined observation set. All other adapters use the documented official read interfaces.
