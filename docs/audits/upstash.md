# Upstash Redis provider audit

Reviewed on 2026-11-30. One native Upstash account connection discovers the Redis databases visible to its read-only key.

## Status and evidence

| Capability | Stage | Evidence and coverage |
| --- | --- | --- |
| Current usage and configured limits | Beta | A fresh authenticated collection saved 70 usage and 40 limit readings across five databases. The connection had no last error. These counts do not identify every individual field or establish plan parity. |
| Provider-reported cost | Beta | A real connection returned daily and monthly statistics by database. FinOpsDeck displays them in USD as provider-reported costs. |
| Connections, REST connections and key count | Beta | A fresh authenticated collection returned all three series. |
| Historical daily requests | Beta | An authenticated import for 2026-11-26 (UTC) persisted dated request readings. Daily cost samples from that import use the same reported USD mapping. |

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

FinOpsDeck reads `total_monthly_billing` and `dailybilling` as decimal USD amounts. The adapter uses the Redis statistics as reported spend, with no invoice provenance or native FOCUS data. Mapping version `upstash/2` keeps the reported amount and leaves BilledCost and EffectiveCost empty. The dashboard prefers the month-to-date reading for each database and excludes overlapping daily amounts and duplicate connections to the same database. When only part of the month is covered, the total is marked partial. Migration `0022` restores the currency on retained cost observations and rebuilds missing reported-cost records. The configured budget comes from a separate API field. [Stats schema](https://upstash.com/docs/devops/developer-api/redis/get_database_stats) · [Redis pricing](https://upstash.com/pricing/redis) · [Cost mapping tests](../../apps/web/test/cost-records.test.ts)

The overview includes the calendar-month USD figures in collected costs and gives billed records precedence where the periods and scopes can overlap. The connected-provider card and the cost records retain the reported amount's provenance. [FOCUS Billed Cost](https://focus.finops.org/docs/specification/v1-4/columns/cost-and-usage/billed-cost/)

## Failure handling and tests

The resource collector fetches at most two databases concurrently and issues two snapshot reads per database. Partial failures preserve successful databases and readings. A 429 propagates the latest Retry-After deadline across successful and failed database reports. The cited Redis Developer API methods publish no numeric endpoint polling quota. A missing field or series yields no point, while an explicit zero survives. Fixture tests cover permission failures, stable pagination, wrong and duplicate resource IDs, successful zero, newest valid timestamp, expired history, invalid optional samples and rate-limit deadlines. [Resource tests](../../packages/providers/test/upstash-account.test.ts) · [Stats, limits and history tests](../../packages/providers/test/platform-finops.test.ts)

## Open findings

Invoice reconciliation and confirmation of the provider's billing cutoff in other accounts remain open. This connection covers Redis. QStash, Vector, Search, balance, invoice detail and per-command time series remain outside its current coverage. [Redis metrics and chart coverage](https://upstash.com/docs/redis/howto/metrics-and-charts)
