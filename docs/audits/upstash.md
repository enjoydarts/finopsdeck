# Upstash provider audit

Reviewed on 2026-12-03. One native Upstash account connection discovers all visible Redis databases and QStash regional users and reads account-wide Vector and Search statistics.

## Status and evidence

| Capability | Stage | Evidence and coverage |
| --- | --- | --- |
| Redis current usage and configured limits | Beta | A fresh authenticated collection saved 70 usage and 40 limit readings across five databases. The connection had no last error. This covers one account and does not establish plan parity. |
| Redis provider-reported cost | Beta | A real connection returned daily and monthly statistics by database. FinOpsDeck displays them in USD as provider-reported costs. |
| Connections, REST connections and key count | Beta | A fresh authenticated collection returned all three series. |
| Historical daily requests | Beta | An authenticated import for 2026-11-26 (UTC) persisted dated request readings. Daily cost samples from that import use the same reported USD mapping. |
| Vector account usage | Experimental | Five measured fields from the documented account report were validated with fixtures. No authenticated Vector account coverage has been verified. |
| Vector account reported cost | Experimental | The same report supplies a decimal amount. The reporting period and reconciliation to an invoice are unverified. |
| Search account usage | Experimental | Five measured fields from the documented account report were validated with fixtures. No authenticated Search account coverage has been verified. |
| Search account reported cost | Experimental | The same report supplies a decimal amount. The reporting period and reconciliation to an invoice are unverified. |
| QStash regional inventory and limits | Experimental | The account list returns discoverable users and their configured numeric limits. Two regions and omission of embedded credentials are covered by fixtures. |
| QStash and Workflow usage and history | Experimental | Dated request, Workflow message and Workflow run counts have independent series. The current dead-letter queue count is separate. |
| QStash regional reported cost | Experimental | Daily USD cost comes from a unique dated sample. The provider also supplies a month-to-date amount without a documented cutoff. |

The dashboard groups Redis usage, billing, resources and limits. It shows complete-day request counts and the latest daily command total as separate series. Vector and Search each have a chart section, with the reported amount first. [Dashboard tests](../../packages/providers/test/dashboard.test.ts)

## API contract

Authentication uses HTTP Basic over HTTPS to api.upstash.com, with the account email and an expiring Developer API key issued with Read Only permission. Marketplace accounts created through Vercel or Fly.io lack this Developer API access. [Authentication](https://upstash.com/docs/devops/developer-api/authentication) · [Account and key requirements](https://upstash.com/docs/devops/developer-api/introduction)

| Read-only endpoint | Parameters and response |
| --- | --- |
| GET /v2/redis/databases | The list is an array with no documented upstream cursor. FinOpsDeck keeps only database ID and name, validates unique identifiers and locally pages four databases at a time. [List Databases](https://upstash.com/docs/devops/developer-api/redis/list_databases) |
| GET /v2/redis/stats/{id} | A snapshot requests period=1h. History requests period=7d and selects a matching completed UTC day. Supported time windows run from an hour to 30 days, with 30d restricted to Pro or Production Pack. [Get Database Stats](https://upstash.com/docs/devops/developer-api/redis/get_database_stats) |
| GET /v2/redis/database/{id} | The request includes credentials=hide and verifies the returned ID. The adapter extracts numeric limits and plan evidence. Passwords, data-plane endpoints and REST tokens are excluded from inventory and observations. [Get Database](https://upstash.com/docs/devops/developer-api/redis/get_database) |
| GET /v2/vector/index/stats | All visible Vector indexes. The endpoint takes no index ID or date and returns one object with no documented cursor. [Get Vector Stats](https://upstash.com/docs/api-reference/vector/get-vector-stats) |
| GET /v2/search/stats | All visible Search indexes. The endpoint takes no index ID or date and returns one object with no documented cursor. [Get Search Stats](https://upstash.com/docs/api-reference/search/get-search-stats) |
| GET /v2/qstash/users | Lists all visible QStash users, with plan and rate/size limit fields. FinOpsDeck retains UUID and region for inventory and reads only supported numeric limits. The response may also contain QStash tokens, which are discarded. [List QStash Users](https://upstash.com/docs/api-reference/qstash/list-qstash-users) |
| GET /v2/qstash/stats/{id} | Reads the visible user's report. FinOpsDeck requests `period=1h` for current and previous-day readings, and `period=7d` for historical reads. [Get QStash Stats](https://upstash.com/docs/api-reference/qstash/get-qstash-stats) |

## Metrics and financial mapping

The stats endpoint supplies daily commands, read/write requests and bandwidth, monthly requests and bandwidth, monthly and current storage, and billing figures. Counts and bytes retain exact decimal representation. Current-day counters lack a documented reset time or timezone. FinOpsDeck assigns calendar-month readings application UTC month bounds. Historical daily requests and cost require a matching dated sample. The provider documents different lookbacks for the daily request chart and the daily cost chart, so the requested seven-day range can have gaps. [Stats schema](https://upstash.com/docs/devops/developer-api/redis/get_database_stats) · [Metrics and charts](https://upstash.com/docs/redis/howto/metrics-and-charts)

Connection and keyspace series carry timestamps and counts. The snapshot emits each latest usable point inside the requested hour with its provider timestamp. Empty, future, stale and malformed samples produce no current reading. REST connections are shown separately. The deprecated monthly script request field always returns zero, so it is excluded. [Stats schema](https://upstash.com/docs/devops/developer-api/redis/get_database_stats)

Quota comparisons use daily bandwidth and instantaneous storage only with matching database and snapshot scope. Command allowance uses plan evidence to interpret an upper-bound integer. Finite configured limits include bytes, commands per second and client counts. Pricing depends on free, pay-as-you-go and fixed plan rules. The request count and the command allowance have different semantics. [Database fields](https://upstash.com/docs/devops/developer-api/redis/get_database) · [Redis pricing](https://upstash.com/pricing/redis)

FinOpsDeck reads `total_monthly_billing` and `dailybilling` as decimal USD amounts. The adapter uses the Redis statistics as reported spend, with no invoice provenance or native FOCUS data. Mapping version `upstash/2` keeps the reported amount and leaves BilledCost and EffectiveCost empty. The dashboard prefers the month-to-date reading for each database and excludes overlapping daily amounts and duplicate connections to the same database. When only part of the month is covered, the total is marked partial. Migration `0022` restores the currency on retained cost observations and rebuilds missing reported-cost records. The configured budget comes from a separate API field. [Stats schema](https://upstash.com/docs/devops/developer-api/redis/get_database_stats) · [Redis pricing](https://upstash.com/pricing/redis) · [Cost mapping tests](../../apps/web/test/cost-records.test.ts)

The overview includes the calendar-month USD figures in collected costs and gives billed records precedence where the periods and scopes can overlap. The connected-provider card and the cost records retain the reported amount's provenance. [FOCUS Billed Cost](https://focus.finops.org/docs/specification/v1-4/columns/cost-and-usage/billed-cost/)

Vector and Search report integer `record_count`, `request`, `rerank_count`, `bandwidth` and `storage`. Bandwidth and storage use bytes. The collector preserves the exact values and observes them at receipt time. The API references provide neither counter reset dates nor time zones. FinOpsDeck therefore plots successive readings and never sums them as period usage. The decimal `billing` field is shown in USD, the pricing currency for both products. Its period is unspecified, so it stays out of the calendar-month sum and FOCUS mapping. Neither reference documents free allowance fields, a minimum plan, a numeric polling limit, or a historical window. [Vector statistics](https://upstash.com/docs/api-reference/vector/get-vector-stats) · [Search statistics](https://upstash.com/docs/api-reference/search/get-search-stats) · [Vector pricing](https://upstash.com/pricing/vector) · [Search pricing](https://upstash.com/pricing/search)

QStash's `daily_billings` and `daily_requests` each need one sample for the selected closed UTC date. Workflow message and run counts come from the matching request sample and retain separate units. The app maps daily USD amounts to reported spend under `upstash/2`, scoped to the regional user UUID. Selectors count the same UUID and charge day only once across duplicate connections. FOCUS BilledCost and EffectiveCost remain unset. The unanchored month-to-date amount is a separate chart and stays out of the calendar-month sum. Missing and explicit zero remain distinct. A zero configured budget denotes no limit and produces no numeric budget reading. Plan pricing and unused allowances are not inferred. [Statistics schema](https://upstash.com/docs/api-reference/qstash/get-qstash-stats) · [Configured limits](https://upstash.com/docs/api-reference/qstash/list-qstash-users) · [QStash pricing](https://upstash.com/pricing/qstash)

## Failure handling and tests

The resource collector fetches at most two databases concurrently and issues two snapshot reads per database. Partial failures preserve successful databases and readings. A 429 propagates the latest Retry-After deadline across successful and failed database reports. The cited Redis Developer API methods publish no numeric endpoint polling quota. A missing field or series yields no point, while an explicit zero survives. Fixture tests cover permission failures, stable pagination, wrong and duplicate resource IDs, successful zero, newest valid timestamp, expired history, invalid optional samples and rate-limit deadlines. [Resource tests](../../packages/providers/test/upstash-account.test.ts) · [Stats, limits and history tests](../../packages/providers/test/platform-finops.test.ts)

The existing first snapshot page adds one GET each for Vector and Search alongside the Redis inventory read. Redis continuations and history run without these two requests. A rejected or partial response affects its own source and preserves readings from the others. HTTP 429 keeps its retry deadline. Missing fields yield no observation. Duplicate keys, non-JSON responses and explicit pagination signals fail validation. [Account statistic tests](../../packages/providers/test/upstash-products.test.ts)

QStash adds one inventory GET and one statistics GET per visible regional user. It reuses the existing four-resource pages and at most two concurrent QStash stats reads. The inventory rejects duplicate IDs and withholds the entire QStash list if it exceeds the 32-user write budget. Rejected inventories do not retire previously saved resources for the affected product. History selects only the requested completed date and skips dates outside the seven-day window. Partial provider responses preserve successful regions. No additional recurring job or database migration is required. [QStash scope and history tests](../../packages/providers/test/upstash-qstash.test.ts)

## Open findings

Invoice reconciliation and confirmation of billing cutoffs remain open. Vector, Search and QStash need real-account validation. Per-index Vector and Search statistics and QStash outcome, bandwidth and throughput series remain open. QStash's report reference does not specify the bandwidth series' unit. Upstash balance, invoice detail and per-command Redis time series remain open. [Redis metrics and chart coverage](https://upstash.com/docs/redis/howto/metrics-and-charts)
