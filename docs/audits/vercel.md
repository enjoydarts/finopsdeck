# Vercel provider audit

Reviewed on 2026-12-03. A connection reads daily FOCUS charges for one Vercel organization with Enterprise teams. The audit compared public API and FOCUS specifications with synthetic reports. Authenticated collection and reconciliation against an organization's billing export remain unverified. [Vercel billing charges](https://vercel.com/docs/rest-api/billing/list-focus-billing-charges)

## Status and evidence

| Capability | Stage | Coverage |
| --- | --- | --- |
| Daily billed and effective costs | Experimental | Fixtures sum team and unallocated charges, including credits, explicit zero and fractional USD. A missing effective amount suppresses that day's effective total. |
| Consumption and pricing quantities | Experimental | Fixtures exercise different native units, exact decimal arithmetic, an explicit zero and paired nulls. Each SKU and unit has its own series. |
| Daily history and native FOCUS cost mapping | Experimental | Historical reads verify the requested Pacific reporting day. Mapping tests produce one organization cost record with distinct billed and effective amounts. |

## API contract

The collector sends one `GET https://api.vercel.com/v1/billing/charges` with a Vercel access token in the Authorization Bearer header. For an organization with Enterprise teams, the organization query takes `orgId`. OrgViewer is sufficient to read the report. OrgAdmin also grants access. Vercel also offers `teamId` and `slug` for team-scoped requests. FinOpsDeck uses only the organization route so charges for every team and unallocated spend are included. Its credential form accepts an organization ID and token. [Endpoint and permissions](https://vercel.com/docs/rest-api/billing/list-focus-billing-charges) · [Access tokens](https://vercel.com/docs/rest-api)

The snapshot requests the previous completed day in America/Los_Angeles. Backfill takes a selected completed date in the same reporting timezone. Each local midnight becomes a UTC instant for the inclusive `from` and exclusive `to`. The decoder checks both bounds for every row, including 23- and 25-hour daylight-saving transition days. Vercel supports daily granularity and a maximum one-year interval per request. The reference gives no separate retention guarantee. [Billing charge periods](https://vercel.com/docs/rest-api/billing/list-focus-billing-charges) · [Collector and history tests](../../packages/providers/test/platform-reports.test.ts)

HTTP 200 streams newline-delimited FOCUS 1.3 records with media type `application/jsonl`. The OpenAPI schema lists USD as the billing currency. One stream contains the requested export and the API specifies no pagination cursor. The collector reads to the end before exposing observations. [Vercel OpenAPI schema](https://openapi.vercel.sh/) · [Billing charges](https://vercel.com/docs/rest-api/billing/list-focus-billing-charges)

## Dashboard and financial interpretation

The dashboard groups the two USD series under Billing and the two quantity series under Usage. Only the billed reading creates a cost record. [Dashboard layout](../../packages/providers/src/dashboard.ts) · [Cost mapping](../../packages/providers/src/cost-mapping.ts)

| Reading | Meaning |
| --- | --- |
| Daily billed cost | The sum of every `BilledCost` in the day, including credits and organization-level adjustments. Vercel can estimate the split between teams while preserving the billed product and day totals. |
| Daily effective cost | The sum of `EffectiveCost`, which reflects amortization and discounts. FinOpsDeck publishes this amount only when every charge supplies it. The daily financial record carries it alongside the billed amount. |
| Consumed and pricing quantities | `ConsumedQuantity` measures consumption in `ConsumedUnit`. `PricingQuantity` uses the denomination in `PricingUnit`. For example, 100 GB of consumption could correspond to a pricing quantity of one unit of 100 GB. Corrections can leave a negative daily quantity. The resource identifier includes the stable `SkuId` and native unit. |

The daily financial record retains the charge interval, a hashed organization ID and the FOCUS input version. A full billing-cycle invoice, credit balance, project itemization, list cost and contracted cost are outside this mapping. For reconciliation, sum the organization's FOCUS rows for the same Pacific reporting date, including entries with a null `SubAccountId`. Older UTC-based readings are kept as archival evidence. Import the affected Pacific dates to restore their active coverage. Vercel's CLI uses Pacific time for date-only arguments and can display Enterprise managed infrastructure units. Match the time range, scope and currency before comparing exports. [FOCUS billed cost](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/billed-cost/) · [FOCUS effective cost](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/effective-cost/) · [Vercel CLI](https://vercel.com/docs/cli/usage)

## Failures and tests

A successful empty stream supplies no observations. A reported zero or a net sum of zero remains visible. Missing billed amounts, unsupported billing currency, mismatched periods, or a quantity without its unit (and vice versa) invalidate the report. Paired null quantities and units produce no reading for that row. A partial HTTP response, malformed JSONL line or stream exceeding the 256 KiB limit produces an error before any totals are emitted. The SDK allows eight seconds per request. [Consumed unit](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/consumed-unit/) · [Pricing unit](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/pricing-unit/) · [HTTP reader](../../packages/plugin-sdk/src/http.ts)

HTTP 401 and 403 produce an authorization error. A 429 carries the retry deadline from `Retry-After` or the Unix-seconds `X-RateLimit-Reset` header when valid. Vercel publishes per-endpoint rate limits, and the charges reference gives no numeric allowance. HTTP 400, 404, 410, 500 and 503 surface as upstream errors. [Vercel error reference](https://vercel.com/docs/rest-api/errors) · [Rate-limit headers](https://vercel.com/docs/rest-api) · [Regression tests](../../packages/providers/test/platform-reports.test.ts)
