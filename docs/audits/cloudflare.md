# Cloudflare provider audit

Reviewed on 2026-11-30. The connection covers one Cloudflare account.

## Status and evidence

| Capability | Stage | Evidence and coverage |
| --- | --- | --- |
| Current usage and D1 inventory | Beta | One real account returned Workers, D1 and R2 analytics and D1 metadata. A fresh collection saved 16 usage observations, including all four new counters. KV returned no groups. |
| Metered cost | Beta | A Billing Read request returned charges spanning two billing-cycle starts. A fresh collection preserved six cost readings. The current usage total matched across the overview, connected dashboard list and provider dashboard. |
| Included allowances | Experimental | Fixtures exercise recognized Workers Standard and R2 Standard allowances. No matching allowance was observed in the live account. |
| Historical usage | Beta | An authenticated import for 2026-11-27 (UTC) completed and saved four analytics readings. The billing source supplied no matching day charges in that run. |
| Daily metered cost comparison | Experimental | Local fixtures verify dated history receipts, empty and partially covered days, exact signed amounts, connection selection, and product reconciliation. Real account comparison remains open. |
| Daily metered cost anomalies | Experimental | Local fixtures cover original-currency thresholds, cycle changes, signed account days, independent product baselines, corrections, and report limits. Live candidate and baseline evidence, provider publication timing, and invoice reconciliation remain unverified. |
| Additional Workers and D1 counters | Beta | The four counters were present in a fresh collection against the authorized account. |

The dashboard groups billing by service and puts Workers and D1 operational counters alongside their usage. A zero count represents a returned value. An empty group supplies no measurement. The earlier live record is summarized in the [provider matrix](../provider-matrix.md#cloudflare-account-collection).

The pre-connection disclosures were checked on 2026-12-03. Metered overage charges use the Pay-as-you-go billing feed and require Billing Read. Analytics access and history depend on dataset entitlements, with Account Analytics Read on the selected account. D1 inventory uses D1 Metadata Read. Workers Paid Standard and R2 Standard allowances require identifiable subscription and meter evidence. The plan of the account used in the prior live checks remains unrecorded. [Metered billing coverage](https://developers.cloudflare.com/billing/manage/billable-usage/) · [GraphQL availability](https://developers.cloudflare.com/analytics/graphql-api/limits/#node-limits-and-availability) · [D1 list permission](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/list/) · [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [R2 allowances](https://developers.cloudflare.com/r2/pricing/#free-tier)

## API contract

| Account-scoped endpoint | Request and response |
| --- | --- |
| POST /client/v4/graphql | A bearer token with Account Analytics Read selects one account and the previous completed UTC day, or a selected historical day. Workers, D1 and R2 return grouped sums. KV groups by action. The collector validates the account tag. [Token scope](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/) · [Workers fields](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/) · [D1 fields](https://developers.cloudflare.com/d1/observability/metrics-analytics/) |
| GET /client/v4/accounts/{id}/d1/database | D1 Metadata Read suffices. The request selects UUID, name and file size, with 100 items per page. The collector checks page number, total, duplicates and UUID shape. A missing size supplies no storage reading. [D1 API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/list/) |
| GET /client/v4/accounts/{id}/billable-usage | Request Billing Read on the selected account. The PayGo feed returns current-cycle rows by default. Historical queries include the subscription renewal anchor with from/to dates and retain rows covering exactly the requested UTC day. Enterprise contracts and fixed recurring charges require other coverage. [API schema](https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/) · [Billing access and coverage](https://developers.cloudflare.com/billing/manage/billable-usage/) |

## Metrics and financial mapping

Workers requests, subrequests and errors are counts. CPU time is converted from microseconds to milliseconds. D1 separates query counts from rows scanned or written. R2 Standard operation-class estimates cover recognized successful operations. KV reports counts for reads, writes, deletes and lists. A unit sampling interval on Workers or D1 marks that group actual. Larger or unknown sampling intervals yield estimates and analytics completeness remains unknown. [R2 analytics](https://developers.cloudflare.com/r2/platform/metrics-analytics/) · [KV analytics](https://developers.cloudflare.com/kv/observability/metrics-analytics/)

Billing totals preserve each reported currency and billing-cycle start. A daily series and a cycle total can overlap. Within one grain, product-family and unclassified charges form a disjoint partition. The FOCUS mapping keeps BilledCost, ContractedCost, EffectiveCost and ListCost independent. An axis contributes a total only when every row has a value for that axis. A report with no complete billed or contracted axis supplies no billed total. Mixed axes from unrelated cycles may cause an overlapping daily group to be omitted while valid cycle totals remain. The source provides an open billing-period start. Its dated daily charges can supply both charge-period bounds. [Billing fields](https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/paygo/)

Period comparison reads one replaceable receipt per imported date and connection. It requires explicit daily BilledCost, matching account and usage category, and one billing anchor for the currency. Charges that could overlap the day with different or uncertain boundaries make the affected total unavailable. A successful empty dated response records missing evidence. A failed read leaves the preceding receipt usable. Current-cycle data may omit charges from products whose cycles have since changed, so those snapshots continue to feed their own views. [Account Billable Usage API](https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/) · [Billing cycles](https://developers.cloudflare.com/billing/manage/billable-usage/)

Daily anomaly review reuses these dated receipts. Its selected UTC day is compared with at least seven eligible days within the preceding 28 dates and the same billing cycle, account, and currency. A recorded zero counts for eligible readings. The receipt time records when FinOpsDeck observed the data. Cloudflare documents the account, charge window, billing anchor, and an ordinarily null `ChargeClass` in the billable usage API. [Account Billable Usage API](https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/)

The existing dated import records whether a bucket contains a non-null `ChargeClass` or a negative billed line before summing. The report excludes adjusted account and product readings from anomaly evaluation. Other disjoint products can still qualify. Exact signed amounts remain available for cost comparison. Older receipts without line-level evidence can supply comparison amounts and require a reimport of the candidate and baseline dates for anomaly review. The internal receipt record adds no migration, and the review adds no provider requests, schedules, notifications, or storage writes. [Anomaly coverage](../billing-coverage.md#daily-cost-anomalies)

The adapter pairs metered consumption with published self-serve included quantities only for recognized service/unit combinations. It omits ambiguous subscription allowances. R2 storage uses decimal byte-months. The meter rules cover Workers Standard requests and CPU milliseconds and R2 Standard Class A operations, Class B operations and storage. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Failure handling and tests

The snapshot starts three independent reads. Later inventory pages only repeat the D1 request. Source status preserves partial success, authorization failures and successful empty responses. Rate-limit deadlines travel with a partial result. The normal API limit is 1,200 requests per five minutes per user/account token. GraphQL has an additional default quota of 300 queries per five minutes and dataset-specific limits. [REST limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/) · [GraphQL limits](https://developers.cloudflare.com/analytics/graphql-api/limits/)

Local tests cover exact day bounds, account mismatches, malformed billing data, empty groups, real zeros, incomplete GraphQL responses, allocation ambiguity and partial permission failures. Only the bearer header carries the token, and account-wide analytic queries omit resource names. [Collection tests](../../packages/providers/test/cloudflare-finops.test.ts) · [Dashboard tests](../../packages/providers/test/dashboard.test.ts)

Anomaly fixtures use saved dated receipts to exercise missing product readings, older imports, positive account totals with adjusted lines, cycle changes, replaced candidates, ambiguous scopes, and oversized reports. Product rankings use the exact decimal increase in the original currency. [Dated evidence tests](../../apps/web/test/cloudflare-cost-evidence.test.ts)

## Open findings

The app offers up to 90 days of backfill. Dataset-specific retention can be shorter, including 31 days for KV. Quota matches, historical billed usage with matching data and reconciliation against the provider invoice remain outstanding. Separate charges for fixed subscriptions, taxes, invoice totals, balance and organization-wide billing have no mapping on these routes. [GraphQL limits](https://developers.cloudflare.com/analytics/graphql-api/limits/) · [KV retention](https://developers.cloudflare.com/kv/observability/metrics-analytics/)
