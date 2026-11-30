# Provider data contracts

Accepted 2026-11-30.

FinOpsDeck uses the existing Cloudflare Worker, D1 and Queue and registers adapters at build time. Managed requests enforce a reviewed origin, provider-specific paths, response limits and deadlines. The database and UI are outside the adapter contract.

## Billing, usage, and limits

The internal cost model follows selected concepts from FOCUS 1.4. It keeps billing and charge periods, original currency, provider source, revision and mapping version. Billed, effective, contracted, reported, estimated and manual amounts remain distinct. The internal model is a partial model. Formal FOCUS ingestion and export require version-specific validation. [FOCUS 1.4 specification](https://focus.finops.org/docs/specification/v1-4/) · [Effective cost analysis](https://focus.finops.org/docs/specification/v1-4/features/effective-cost-analysis/)

The first cost mappings included Cloudflare, OpenRouter, and Upstash. Cloudflare supplies period or day charges in its Billable Usage feed. `BilledCost` and `ContractedCost` are saved independently. Migrated Cloudflare amounts that lack column provenance retain a reported amount. OpenRouter maps credit-denominated Activity spend apart from balance and BYOK usage. The Upstash Redis audit withdrew the monetary mapping because the stats schema does not confirm currency and scale. Raw values remain available in stored source observations and are excluded from money totals. [Upstash Redis audit](../audits/upstash.md) The overview totals only retrieved billed amounts for the UTC month, groups by original currency, and excludes unresolved account scope overlaps. Individual reports remain available at their original granularity. [Cloudflare billable usage](https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/) · [OpenRouter Activity](https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity) · [Upstash stats](https://upstash.com/docs/devops/developer-api/redis/get_database_stats)

Quota windows preserve the source unit, scope, time boundary, limit type, quality, and observation time. Workers and R2 billing meters and matching Upstash database limits populate the first quota mappings. Utilization requires a matching usage basis and a positive finite limit. Unknown bounds stay absent. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [R2 free tier](https://developers.cloudflare.com/r2/pricing/#free-tier) · [Upstash database metadata](https://upstash.com/docs/devops/developer-api/redis/get_database)

## Synchronization and migration

The collector writes cost and quota records within the existing connection lease. Historical imports use the same queue budget and leave live quota alert state intact. A source failure preserves earlier valid data with its observation time. The queue defers transient failures using jittered backoff and honours a provider's `Retry-After` when returned by the managed request. The UI keeps provider declarations, scoped evidence from the latest successful checks, and verification evidence distinct.

The migrations are additive. The existing metric, alert, project, REST and MCP interfaces remain available during migration. Known legacy cost observations are mapped at migration time. Quota windows populate during subsequent collections. Account resource collectors discover the inventory, reuse it across bounded jobs, and retain historical measurements for removed resources. A connection's credential and the provider API determine the visible scope. [Account coverage](../account-scopes.md)
