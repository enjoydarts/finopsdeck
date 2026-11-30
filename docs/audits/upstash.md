# Upstash Redis provider audit

Reviewed on 2026-11-30. One native Upstash account connection discovers the Redis databases visible to its read-only key.

## Status and evidence

| Capability | Stage | Evidence and coverage |
| --- | --- | --- |
| Current usage and configured limits | Beta | Prior staging observations contained 55 usage and 40 limit readings. At the time of the check the connected account had no last error. These counts do not identify every individual field or establish plan parity. |
| Provider-reported cost | Experimental | A real connection returned the raw stats fields. The display and FOCUS mapping remain unavailable because the read schema gives no currency or scale and an invoice match is unavailable. |
| Connections, REST connections and key count | Experimental | The stats schema and fixtures cover all three series. Current connected-account evidence for the new measurements is pending. |
| Historical daily requests and cost | Experimental | Fixtures cover completed days with matching source points. A successful live backfill was unconfirmed. |

The dashboard groups Redis usage, billing, resources and limits. It shows complete-day request counts and the latest daily command total as separate series. The resource section assigns a line chart to each new connection and key count gauge. [Dashboard tests](../../packages/providers/test/dashboard.test.ts)

## API contract

Authentication uses HTTP Basic over HTTPS to api.upstash.com, with the account email and an expiring Developer API key issued with Read Only permission. Marketplace accounts created through Vercel or Fly.io lack this Developer API access. [Authentication](https://upstash.com/docs/devops/developer-api/authentication) · [Account and key requirements](https://upstash.com/docs/devops/developer-api/introduction)

| Read-only endpoint | Parameters and response |
| --- | --- |
| GET /v2/redis/databases | The list is an array with no documented upstream cursor. FinOpsDeck keeps only database ID and name, validates unique identifiers and locally pages four databases at a time. [List Databases](https://upstash.com/docs/devops/developer-api/redis/list_databases) |
| GET /v2/redis/stats/{id} | A snapshot requests period=1h. History requests period=7d and selects a matching completed UTC day. Supported time windows run from an hour to 30 days, with 30d restricted to Pro or Production Pack. [Get Database Stats](https://upstash.com/docs/devops/developer-api/redis/get_database_stats) |
| GET /v2/redis/database/{id} | The request includes credentials=hide and verifies the returned ID. The adapter extracts numeric limits and plan evidence. Passwords, data-plane endpoints and REST tokens are excluded from inventory and observations. [Get Database](https://upstash.com/docs/devops/developer-api/redis/get_database) |

## Metrics and financial mapping

The stats endpoint supplies daily commands, read/write requests and bandwidth, monthly requests and bandwidth, monthly and current storage, and billing figures. Counts and bytes retain exact decimal representation. Current-day counters lack a documented reset time or timezone. FinOpsDeck assigns calendar-month readings application UTC month bounds. Historical daily requests and cost require a matching dated sample. The provider documents different lookbacks for the daily request chart and the daily cost chart, so the requested seven-day range can have gaps. [Stats schema](https://upstash.com/docs/devops/developer-api/redis/get_database_stats) · [Metrics and charts](https://upstash.com/docs/redis/howto/metrics-and-charts)

Connection and keyspace series carry timestamps and counts. The snapshot emits each latest usable point inside the requested hour with its provider timestamp. Empty, future, stale and malformed samples produce no current reading. REST connections are shown separately. The deprecated monthly script request field always returns zero, so it is excluded. [Stats schema](https://upstash.com/docs/devops/developer-api/redis/get_database_stats)

Quota comparisons use daily bandwidth and instantaneous storage only with matching database and snapshot scope. Command allowance uses plan evidence to interpret an upper-bound integer. Finite configured limits include bytes, commands per second and client counts. Pricing depends on free, pay-as-you-go and fixed plan rules. The request count and the command allowance have different semantics. [Database fields](https://upstash.com/docs/devops/developer-api/redis/get_database) · [Redis pricing](https://upstash.com/pricing/redis)

The provider labels daily and monthly billing as cost and supplies a monthly budget as a configuration setting. The endpoint does not specify currency, value scale, invoice-level amounts, effective cost, list cost or contracted cost. FinOpsDeck's existing display assumes USD. Mapping version upstash/2 retains source amounts as reported cost and leaves FOCUS BilledCost empty. The migration reclassifies historical source amounts. A matching statement is needed to establish scale and currency. [Stats schema](https://upstash.com/docs/devops/developer-api/redis/get_database_stats) · [Database fields](https://upstash.com/docs/devops/developer-api/redis/get_database) · [Cost mapping tests](../../apps/web/test/cost-records.test.ts)

## Failure handling and tests

The resource collector fetches at most two databases concurrently and issues two snapshot reads per database. Partial failures preserve successful databases and readings. A 429 propagates the latest Retry-After deadline across successful and failed database reports. The cited Redis Developer API methods publish no numeric endpoint polling quota. A missing field or series yields no point, while an explicit zero survives. Fixture tests cover permission failures, stable pagination, wrong and duplicate resource IDs, successful zero, newest valid timestamp, expired history, invalid optional samples and rate-limit deadlines. [Resource tests](../../packages/providers/test/upstash-account.test.ts) · [Stats, limits and history tests](../../packages/providers/test/platform-finops.test.ts)

## Open findings

Reconciliation needs a dated, nonzero provider billing example with a known currency and scale, the provider's reporting timezone and the pricing plan. A live history run, capability-specific dashboard reconciliation and evidence for the new snapshot gauges are pending. QStash, Vector, Search, balance, invoice detail and per-command time series have no coverage in this Redis connection. [Redis metrics and chart coverage](https://upstash.com/docs/redis/howto/metrics-and-charts)
