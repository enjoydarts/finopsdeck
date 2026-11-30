# Provider data contracts

Accepted 2026-11-30.

FinOpsDeck uses the existing Cloudflare Worker, D1 and Queue and registers adapters at build time. Managed requests enforce a reviewed origin, provider-specific paths, response limits and deadlines. The database and UI are outside the adapter contract.

## Billing, usage, and limits

The internal cost model follows selected concepts from FOCUS 1.4. It keeps billing and charge periods, original currency, provider source, revision and mapping version. Billed, effective, list, contracted, reported, estimated and manual amounts remain distinct. The internal model is a partial model. Native FOCUS source mappings retain their input version. Formal FOCUS exports require version-specific dataset validation. [FOCUS 1.4 specification](https://focus.finops.org/docs/specification/v1-4/) · [Effective cost analysis](https://focus.finops.org/docs/specification/v1-4/features/effective-cost-analysis/) · [Vercel audit](../audits/vercel.md)

Cloudflare supplies period or day charges in its Billable Usage feed. The ledger stores `BilledCost` and `ContractedCost` independently. Migrated Cloudflare amounts that lack column provenance retain a reported amount. OpenRouter maps credit-denominated Activity spend apart from balance and BYOK usage. Upstash Redis stores statistics as reported USD spend and prefers month-to-date totals over overlapping daily values. [Cloudflare audit](../audits/cloudflare.md) · [OpenRouter audit](../audits/openrouter.md) · [Upstash Redis audit](../audits/upstash.md)

The UTC calendar-month billed total sums `BilledCost` by original currency. The collected spend total also includes eligible provider-reported charges, such as the Upstash Redis statistics. The rollups exclude unresolved account scope and overlapping reported charges. Effective cost and other cost axes keep their own values. Individual reports retain their original granularity. [Monthly rollup](../../apps/web/src/lib/server/cost-records.ts)

Quota windows preserve the source unit, scope, time boundary, limit type, quality, and observation time. Workers and R2 billing meters and matching Upstash database limits populate the first quota mappings. Utilization requires a matching usage basis and a positive finite limit. Unknown bounds stay absent. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [R2 free tier](https://developers.cloudflare.com/r2/pricing/#free-tier) · [Upstash database metadata](https://upstash.com/docs/devops/developer-api/redis/get_database)

## Synchronization and migration

The collector writes cost and quota records within the existing connection lease. Historical imports use the same queue budget and leave live quota alert state intact. A source failure preserves earlier valid data with its observation time. The queue defers transient failures using jittered backoff and honours a provider's `Retry-After` when returned by the managed request. The UI keeps provider declarations, scoped evidence from the latest successful checks, and verification evidence distinct.

The migrations are additive. The existing metric, alert, project, REST and MCP interfaces remain available during migration. Known legacy cost observations are mapped at migration time. Quota windows populate during subsequent collections. Account resource collectors discover the inventory, reuse it across bounded jobs, and retain historical measurements for removed resources. A connection's credential and the provider API determine the visible scope. [Account coverage](../account-scopes.md)
