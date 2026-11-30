# Anthropic

Reviewed on 2026-11-30 for adapter `anthropic`. [Verification criteria](README.md)

## Capability evidence

| Capability | Status | Scope and evidence |
| --- | --- | --- |
| Daily provider-reported cost | Experimental | Synthetic responses exercise the organization total, exact USD conversion and export watermark. A comparison with the organization's original report is pending. |
| Daily organization usage | Experimental | Synthetic responses exercise token counts, web searches and the separate request totals returned by the usage and cost endpoints. |
| Prepaid balance, free allowances, spend limits and resource inventory | Unassessed | The two analytics reads expose organization consumption. Enterprise spend limits require a distinct API and scope. [Spend Limits API](https://platform.claude.com/docs/en/manage-claude/spend-limits-api) |
| Invoice amounts and native FOCUS | Planned | Analytics supplies a discounted, pre-credit usage charge. The integration has no invoice or native FOCUS input. |

At 11:31 UTC on November 30, staging reported `partial` and `upstream_error`, with no successful collection timestamp or stored observations. A subsequent authenticated run returned HTTP 404 from both organization Analytics endpoints. The application had been propagating these statuses as `upstream_error`. A separate decoder regression rejected a valid empty Analytics export as `invalid_response`. [Analytics regressions](../../packages/providers/test/anthropic-analytics.test.ts) · [Console compatibility tests](../../packages/providers/test/anthropic-legacy.test.ts)

At 12:10 UTC a fresh scan retried both reports through the Enterprise compatibility endpoints. Anthropic returned HTTP 401 for both. The connection recorded `unauthorized` with no saved measurements. Those requests established that the saved credential could not read the Enterprise reports at that time. The Console reports also accept a personal or service-account key with organization access. [Console report authentication](https://platform.claude.com/docs/en/manage-claude/usage-cost-api#authentication) · [Enterprise Analytics authentication](https://platform.claude.com/docs/en/manage-claude/analytics-api)

At 12:52 UTC a collection with the saved credential reached both compatibility APIs. The primary Analytics routes returned HTTP 404, the Enterprise cost and usage reports returned HTTP 401, and the Console cost and Messages usage reports returned HTTP 403. The collection stored zero measurements. An authorized organization credential is required for a live cost and usage comparison. Both capabilities remain Experimental.

## API contract

Two HTTPS GETs to `api.anthropic.com` read the previous closed UTC day. Each sends `starting_at` inclusive, `ending_at` exclusive and `limit=1`. Omitting grouping and time buckets requests a single total for the range. No actor identifiers, workspace inventory or model-level details are collected. [Request and response contract](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api)

| Endpoint | Observation fields |
| --- | --- |
| `/v1/organizations/analytics/cost` | `cost.amount` and `cost.currency` supply daily USD cost. `cost.requests` supplies its associated request count, which includes execution spans for sandbox activity. [Cost schema](https://platform.claude.com/docs/en/api/beta/organization/analytics/cost/list) |
| `/v1/organizations/analytics/usage` | `usage` supplies total, uncached input, output and cache-read tokens, cache-write tokens at five-minute and one-hour retention, web searches and usage request counts. Total tokens already include component counts. [Usage schema](https://platform.claude.com/docs/en/api/beta/organization/analytics/usage/list) |

The header set is `x-api-key`, `anthropic-version: 2026-10-21` and `anthropic-beta: analytics-usage-cost-2026-08-24`. Claude Console accepts an Admin API key or a personal/service-account key that has the required organization permissions and is unrestricted by workspace. Workspace-scoped inference keys cannot read these reports. An Enterprise primary owner enables analytics and creates a key with `read:analytics`. Seat-based Enterprise plans expose usage-credit spending, and the beta excludes HIPAA-ready organizations. A parent report may omit HIPAA-ready children. [Console authentication](https://platform.claude.com/docs/en/manage-claude/admin-api#authentication) · [Enterprise access](https://platform.claude.com/docs/en/manage-claude/analytics-api) · [Beta availability](https://platform.claude.com/docs/en/api/beta/organization/analytics/cost/list)

When a primary Analytics endpoint returns HTTP 404, the documented Console Admin prefix `sk-ant-admin01-` selects the Console compatibility endpoint for that report. For other keys, the collector first calls the Enterprise compatibility endpoint. HTTP 401, 403 or 404 from the Enterprise route can leave a valid Console identity unresolved, so the collector then tries the corresponding Console report once. Each route enforces its own access controls, and a successful read completes that report. Compatibility reads use the original host and dates, `x-api-key`, API version `2023-06-01`, `bucket_width=1d`, `limit=1`, and no beta header or grouping. At most six GETs are needed per day. Rate limits and server failures stop the affected report. [Admin key types](https://platform.claude.com/docs/en/manage-claude/admin-api-keys) · [API versions](https://platform.claude.com/docs/en/api/versioning) · [Legacy report coverage](https://platform.claude.com/docs/en/manage-claude/usage-cost-api)

| Compatibility endpoint | Fields and evidence |
| --- | --- |
| `/v1/organizations/cost_report` | Reads `data[0].results[0].amount` in decimal USD cents. The cost record cites this report and retains the reported-cost axis. [Legacy cost schema](https://platform.claude.com/docs/en/api/beta/organization/cost_report/retrieve.md) |
| `/v1/organizations/usage_report/messages` | Reads the five Messages API token components and web-search count. The report supplies neither request counts nor an explicit total token count. For Enterprise credentials this source excludes some Claude Code, Cowork and chat usage. [Legacy usage schema](https://platform.claude.com/docs/en/api/beta/organization/usage_report/retrieve_messages.md) · [Enterprise coverage](https://platform.claude.com/docs/en/manage-claude/usage-cost-api#claude-enterprise-organizations) |
| `/v1/organizations/analytics/cost_report` | Enterprise returns the post-discount amount in fractional USD cents and a nullable request count. The cost record cites the Enterprise report. [Enterprise cost schema](https://platform.claude.com/docs/en/api/beta/organization/analytics/cost_report/list.md) |
| `/v1/organizations/analytics/usage_report` | Enterprise returns five token components, web searches and a nullable usage request count. The legacy response omits an explicit total token count. [Enterprise usage schema](https://platform.claude.com/docs/en/api/beta/organization/analytics/usage_report/list.md) |

All four compatibility endpoints include the requested UTC bucket on inactive days. Empty `results` yield no reading, and explicit zero is preserved. A missing day, unexpected cursor, populated grouping dimension or multiple rows fail validation. Console reports provide no export watermark. Enterprise reports include `data_refreshed_at`, which must cover day-end before a row can be collected. [Console reports](https://platform.claude.com/docs/en/manage-claude/usage-cost-api) · [Enterprise compatibility tests](../../packages/providers/test/anthropic-enterprise-legacy.test.ts)

## Freshness, paging and failures

History accepts starts from January 1, 2026 within a rolling 365 days, for at most 31 days per request. The adapter reads one UTC day. Anthropic exports typically refresh within four hours, sometimes taking up to 24 hours. Reconciliation can revise a month through about the seventh day of the next month. The adapter retains the provider timestamp on accepted observations. [Time windows and freshness](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api)

A null watermark with an empty data array means no export covers the request. A watermark earlier than day-end means a published row can be incomplete. Both yield no daily reading. An empty final page produces no numeric observation. A reported zero on a complete row survives. Malformed dates, contradictory metadata, multiple rows or a continuation on the ungrouped total fail validation. For grouped reports the API uses an opaque `next_page` cursor. A 410 on an expired cursor requires restarting the query. [Export and cursor schema](https://platform.claude.com/docs/en/api/beta/organization/analytics/cost/list)

HTTP 401 and 403 map to `unauthorized`, 429 to `rate_limited` with the provider's Retry-After deadline when supplied, and other unsuccessful statuses to `upstream_error`. Enterprise analytics defaults to 60 requests per minute shared by the organization. A failure in one read preserves observations from the other when available. A simultaneous denial and transient error keeps the collection eligible for retry. Failed reports supply no costs or counts. [Enterprise rate limits](https://platform.claude.com/docs/en/manage-claude/analytics-api) · [Claude API errors](https://platform.claude.com/docs/en/api/errors) · [Collector implementation](../../packages/providers/src/collection-reports.ts)

## Financial treatment

Anthropic sends the post-discount amount as decimal cents. FinOpsDeck shifts the decimal two places, preserving the sign and fractional cents. A reported `0.000001` cents is `0.00000001` USD. The list-price amount is a separate field. Priority Tier commitment fees are billed separately, and credits can change the customer's payable amount. Accordingly the daily amount is eligible for provider-reported spending only. BilledCost and EffectiveCost require additional billing evidence. [Cost definition and Priority Tier coverage](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) · [FOCUS BilledCost](https://focus.finops.org/docs/specification/v1-4/columns/cost-and-usage/billed-cost/)

Synthetic tests cover the exact URL and auth headers, fractional cents, signed amounts, zero and missing readings, partial refreshes, malformed or nonterminal pages, UTC day boundaries, permission errors, rate-limit deadlines and upstream errors. The staging connection and the provider Console still require a same-period comparison of both cost and usage before promotion. [Analytics regressions](../../packages/providers/test/anthropic-analytics.test.ts) · [Report fixtures](../../packages/providers/test/reports.test.ts)
