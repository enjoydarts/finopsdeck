# Read-only API and MCP

Create an access token in Settings to read data from another client. Pass it in the `Authorization: Bearer` header. Tokens are shown once, expire on the selected date, and can be revoked in Settings.

## REST

The [OpenAPI 3.1 contract](openapi.json) describes the deployed REST reads and their response schemas. Regenerate it with `node scripts/openapi.mjs`. CI checks it against the route inventory and public types.

- `GET /api/v1/providers`
- `GET /api/v1/connections`
- `GET /api/v1/connections/{id}`
- `GET /api/v1/usage`
- `GET /api/v1/quotas`
- `GET /api/v1/costs`
- `GET /api/v1/cost-anomalies`
- `GET /api/v1/cost-changes`
- `GET /api/v1/balances`
- `GET /api/v1/forecast`
- `GET /api/v1/fixed-costs`
- `GET /api/v1/allowance-forecasts`
- `GET /api/v1/balance-forecasts`
- `GET /api/v1/alerts`
- `GET /api/v1/health`
- `GET /api/v1/exports?format=csv`
- `GET /api/v1/exports?format=json`

List requests accept a `limit` from 1 to 100 and the `meta.nextCursor` value from the previous response. Observation requests can select a connection with `connectionId` and a UTC date range with `from` and `to`. The end is exclusive. Exports contain up to 1,000 retained observations. JSON reports truncation in `meta.truncated`. CSV reports it in the `X-FinOpsDeck-Truncated` response header. Monetary values use decimal strings and ISO currency codes.

`GET /api/v1/forecast` reports the current UTC calendar month and accepts `connectionId`. Its metadata gives the month boundaries. Each series has a source metric, the required upstream reference `sourceRef`, coverage, currency, method, end-exclusive `observedThrough` date, latest observation time `lastObservedAt` and count of comparable `observedDays`. Unavailable projections carry a reason and a null amount.

Anthropic's `utc_daily_usage_run_rate` uses the primary Usage and Cost Analytics report from the FOCUS-aligned ledger. The latest eligible revision must cover an account's full UTC day in USD and have a provider update timestamp at or after the end of that day and at or before receipt. Missing amounts, incompatible source revisions and ties leave gaps. Confirmed zeros count as observations. This projection covers discounted pre-credit usage and omits separate commitment fees. Provider amounts can be revised later. [Anthropic cost and freshness semantics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api#cost-endpoint)

OCI's `utc_daily_reported_cost_run_rate` uses saved tenancy-wide Cost Analysis `daily_cost` readings in each original currency. Supply `connectionId` to select one saved connection. If you omit it, OCI requires a single saved connection. A UTC day qualifies 48 hours after its ending midnight. Each estimate requires at least three mature days and an eligible reading for every mature day since the month began. A recorded zero counts. Missing, empty, invalid, partial or competing revisions leave a gap. OCI values describe reported consumption costs and keep their original amount semantics. [Oracle Cost Analysis](https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm)

OpenAI uses the same reported-cost method for one saved organization's ungrouped Costs report. Each native currency needs an eligible value for every mature UTC day since the month began, with at least three days. The application waits 24 hours after the day ends and uses receipts at or after that cutoff. The API publishes no finality timestamp. Later revisions, missing values, or currency replacements can leave gaps. [OpenAI Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs)

Cloudflare's Experimental `utc_daily_metered_cost_run_rate` uses `cloudflare.daily_billed_usage_cost` from the selected connection's dated Pay-as-you-go billable usage receipts. Each original currency needs explicit daily `BilledCost` for one payer, a `BillingPeriodStart` equal to 00:00 UTC on the first of the month, and an eligible amount on every expected day since the month began. At least three days are required. An explicit zero counts. Empty, incomplete, adjusted, unverified, or conflicting evidence leaves a gap. FinOpsDeck includes the previous UTC day in the expected range at 06:00 UTC or earlier if a dated receipt is already saved. This is an application cutoff, and Cloudflare publishes no finality guarantee for that time. [Billable Usage V1](https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/) · [Cloudflare forecast coverage](billing-coverage.md#month-end-forecasts)

`meta.ociCoverage`, `meta.openaiCoverage`, and `meta.cloudflareCoverage` include `state`, the selected `connection` (`id` and `label`) or null, and `expectedThrough`, the end-exclusive date of the expected mature coverage for this month. `expectedThrough` is null when there is no selected report scope or mature day this month. `unavailableCurrencies` lists observed currency codes for which no day remains eligible. Cloudflare also returns `misalignedCurrencies` in currency-code order for currencies with a known billing anchor different from the UTC month start. These codes also appear in `unavailableCurrencies`. A row's `observedThrough` is the end-exclusive date of its last eligible observation and can coexist with gaps.

| Coverage state | Meaning |
| --- | --- |
| `no_connection` | No saved connection for this provider matches the request. |
| `ambiguous_scope` | The report cannot isolate one reporting scope. Supply a saved connection ID when the provider has several connections. |
| `waiting_for_period` | The current month has no mature day yet. |
| `unavailable` | The selected scope has no eligible readings for the mature days. |
| `ready` | The report has eligible readings. Each series' `reason` and `forecast` give its projection status. |
| `too_many` | The daily evidence exceeds the provider report's evidence limit. |

The month-end estimate uses the mean observed daily cost for the remaining days. `scenarioRange` uses the observed minimum and maximum instead, while keeping actual observed charges. `backtest` shows the count of scored days and the mean absolute one-day forecast error in the original currency. It uses the latest stored revisions and trains each prediction on at least three earlier complete days. Cloudflare also requires those training receipts to have been available before the scored UTC day ended. A range or backtest is null if the data cannot support it. If the forecast scan exceeds 100 series, query one connection at a time.

For eligible Anthropic and Cloudflare usage forecasts, `fixedCosts` adds matched `billed` and pending `scheduled` recurring fees for the same connection and currency. `monthEndTotal` includes the usage projection and each eligible fixed charge once. A missing usage forecast or unresolved fixed charge leaves this total and its scenario range null. Cloudflare's estimate covers metered usage and known contract fees and leaves the future invoice amount unknown. OCI and OpenAI return `fixedCosts: null` because their reported amounts can overlap with contract charges. The standalone fixed-cost report shows supported contract evidence.

`GET /api/v1/fixed-costs` reports the current UTC calendar month. It returns each renewal occurrence, the original quote, known payable amount, matched billed amount, and state. Totals separate verified billed matches, scheduled payments, and the unresolved count by original currency. Contract links and credentials are excluded. A result exceeding the reconciliation scan limit returns empty data and `truncated: true`.

The allowance and balance forecast endpoints each accept an optional `connectionId` UUID. They return up to 100 rows in `data.rows`, a `data.truncated` flag and the evaluation timestamp in `meta.asOf`. A truncated result has no rows. The `reason` field explains an unavailable result or current state. A null event time or scenario bound means there is no supported estimate within the model horizon.

- Allowance forecasts cover Resend monthly emails per account, Hostinger Reach monthly emails per order, and Turso row reads, row writes, and bytes synced per organization. They require a provider-reported included allowance with a finite limit, start and end timestamps for the current UTC calendar month, and a reset at the end of that month. A same-generation sample with an explicit zero limit gives `at_limit` with a null projected date. After an upgrade or credential change, the next qualifying collection establishes the sample. Unlimited and unknown limits are omitted. `scopeId` is `account` or a Reach order ID such as `reach-order/31`. `scopeLabel` contains the saved resource name when available and is null otherwise. [Resend usage](https://resend.com/docs/api-reference/usage/retrieve-usage) · [Hostinger Reach limits](https://docs.hostinger.com/api-reference/endpoints/reach/profiles/get-remaining-plan-limits.md) · [Turso usage and billing](https://docs.turso.tech/help/usage-and-billing)
- The allowance model compares consecutive daily changes for the same scope. It returns observed usage, the limit, the reset timestamp, average daily usage, the projected limit date, and retrospective daily absolute error in the counter's `unit`. The slowest and fastest observed rates form the date range. A gap stops the history scan. Meter corrections and changes in the limit or credential generation restart the series. Turso also restarts after a plan or organization change or a changed counter without matching plan evidence. Projections must fall before the reset. `projectedOverageCost` is null for all supported allowances.

Wallet depletion forecasts use the average of seven consecutive usage debit days to project up to 365 days from the saved balance timestamp, assuming no new funding. The range uses the highest and lowest observed daily rates. The optional backtest compares a prior seven-day estimate with the latest eligible day when the training evidence was available at the cutoff. The inclusive `sampleStart`, exclusive `sampleEnd`, and backtest date are calendar dates in `sampleTimeZone`. Balance observations and projected times are UTC timestamps.

- MatMul Cloud’s `posted_usage_no_funding` method uses the current USD wallet balance and seven complete UTC posting days of usage debits. [MatMul billing](https://matmul.cloud/docs/api#billing)
- Moonshot’s `daily_bill_usage_no_funding` method uses a verified organization’s current Admin API available balance and seven complete Asia/Shanghai daily bills for the same regional payer and original currency (USD or CNY). Each day’s bill becomes ready at 07:00 Asia/Shanghai the next day. The model uses the billed total of cash and voucher deductions. It excludes top-ups, new vouchers, expirations and refund effects from the usage-only scenario. Missing or withdrawn bills leave the projection unavailable. An explicit zero in a complete bill counts as a day. Inference-only connections have no verified organization wallet row. Forecasts read the evidence saved by collection. [Moonshot global daily bills](https://platform.kimi.ai/docs/admin-api/billing-daily-bills) · [Moonshot China daily bills](https://platform.kimi.com/docs/admin-api/billing-daily-bills)

Add a `projectId` and a UTC date range to `GET /api/v1/costs` to list allocations for that project. The result gives the allocated amount, source observation, and the share and project name effective at the billing cutoff. The `to` date is exclusive.

`GET /api/v1/cost-anomalies` reads stored reported costs for `provider=oci` (default), `anthropic`, or `cloudflare`. For OCI and Cloudflare, use the optional `connectionId` UUID to select one saved connection. Omitting it requires a single saved connection for that provider. Anthropic uses its existing single-connection scope and accepts only `provider`. The optional Cloudflare `date` must be a closed UTC date in `YYYY-MM-DD` form. It defaults to the previous UTC day. Unknown, repeated, or invalid parameters return `400`.

The response contains an unpaginated report in `data` and the UTC evaluation time in `meta.asOf`. OCI evaluates the latest UTC day that ended at least 48 hours before evaluation. Each series stays in its original reported currency. Anthropic evaluates the previous UTC day in USD. Each assessment uses the preceding 28 UTC dates and requires at least seven comparable baseline days. It includes the result and reason, exact decimal amounts when available, the baseline bounds and usable day count, and any dated evidence for the finding. `thresholds.minimumAbsoluteIncrease` is an exact decimal string in the reported currency. `thresholds.minimumRelativeIncreaseBps` is an integer number of basis points, with `5000` representing 50%. These fields report the saved values or the defaults used for that assessment, including for an unavailable assessment when its scope and currency are known.

OCI service and resource details are evaluated independently for each currency. Each dimension gives counts of present, comparable, and anomalous entries, with up to five findings. Check the report state for connection scope and account data availability, and each series' detail state for breakdown availability.

The Cloudflare report assesses metered `BilledCost` from saved dated history imports. Each baseline uses eligible days from the same billing account, period, and currency. An explicit zero can count as an observation. Each currency series exposes its `billingPeriodStart` and receipt `observedAt` when available. `sourceRef` points to the provider API. [Cloudflare anomaly coverage](billing-coverage.md#daily-cost-anomalies)

| Cloudflare report state | Meaning |
| --- | --- |
| `no_connection` | No saved Cloudflare connection matches the request. |
| `ambiguous_scope` | Select one saved Cloudflare connection, or the saved readings cannot establish a single billing account. |
| `too_many` | The saved evidence exceeds the report limit. |
| `unavailable` | The selected scope has no reported currency to assess in the requested window. |
| `assessed` | The report contains per-currency results. Each assessment gives its own outcome, including gaps in the candidate or baseline. |

Each series' `receiptState` describes its candidate day. A `comparable` receipt has eligible charge evidence. `adjustment` marks an account day excluded by a correction or negative charge. `unverified` indicates that the receipt lacks line-level evidence to check for adjustments. `missing` indicates that the requested date has no usable receipt for that currency. An adjusted or unverified series retains its confirmed signed amount in `assessment.observed`. The assessment reports whether the comparison has enough eligible readings. Reimport older candidate and baseline dates through **Import history** to capture adjustment evidence.

Cloudflare product details have their own `ready`, `unavailable`, or `too_many` state and give counts of present, comparable, and anomalous products. Each currency includes up to five findings with a product ID, label, and assessment. The review is read-only and can change as stored receipts are revised.

`GET /api/v1/cost-changes` compares one saved provider account. Choose `provider=oci` (default), `anthropic`, `cloudflare`, `openai`, `github`, or `openrouter`. The default `period=day` compares the two most recent closed reporting days. `week` compares consecutive seven-day windows. Both returned UTC windows include their `start` date and exclude their `end` date. `monthToDate` compares an equal number of elapsed days, capped by the shorter month. `month` compares the last two fully closed calendar months, which may have different lengths. OCI windows account for the provider's 48-hour reporting delay.

With `provider=cloudflare`, `provider=openai`, `provider=github`, or `provider=openrouter`, you can select a saved connection by its `connectionId` UUID. Multiple eligible connections for the selected provider require a selection. With several connections and no selection, or when the selected evidence spans incompatible billing accounts, `data.state` is `ambiguous_scope`. A UUID that matches no eligible connection for that provider returns `no_connection`. Supplying `connectionId` for OCI or Anthropic returns `400`.

For Cloudflare, each amount covers metered usage from validated daily `BilledCost` for the same account in its original billing currency. The evidence comes from dated history imports and the existing opt-in daily billing capture. Fixed subscription charges and final invoice totals are outside this comparison. A recorded zero counts as an observed day, and negative revisions retain their sign. Days with missing or unconfirmed billing evidence leave a gap for that currency. [Cloudflare comparison coverage](billing-coverage.md#cost-changes)

For each comparable Cloudflare currency, `cloudflareZoneCoverage` is `complete` when zone evidence reconciles to every daily amount. `resources.items` then lists verified zones with IDs of the form `zone/<32 lowercase hexadecimal characters>`, a display name or zone ID as the label, and signed `current`, `previous`, and `delta` decimal amounts. `resources.residual` holds charges without a verified ID and can represent the entire currency total when no tagged charges are present. `cloudflareZoneCoverage` is `unavailable` for missing or unverified detail and `too_many` when report limits withhold the detail. Both states return an empty zone list and keep the comparable account total in the resource residual. If coverage fields alone exceed the remaining report budget, the account results remain available and the zone status can be omitted. REST and MCP report the same data. [Cloudflare zone evidence](audits/cloudflare.md#billing-zone-cost-comparison)

For OpenAI, the report uses one connection's saved ungrouped Organization Costs amounts. A later completed read can revise the amount or currency, or leave the UTC day without an amount. Missing and conflicting days yield coverage gaps. FinOpsDeck project allocations and OpenAI's separate grouped cost report have different scopes. [OpenAI Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs)

For GitHub, the report uses one verified personal connection's complete daily usage summary in USD. The amount is the net metered total after usage discounts. Empty, partial and conflicting evidence leaves a gap. When every day has product totals that reconcile to its saved amount and observation time, `comparisons[].services` contains product contributions. Cost totals and saved project allocations remain available when the product evidence is missing or exceeds report limits. [GitHub comparison evidence](audits/github.md#personal-cost-comparison)

For OpenRouter, the report uses the selected connection's saved account-wide Activity `usage` in USD. Explicit zero counts as an observed day. A newer successful empty Activity response withdraws the earlier amount for that connection and day, so the comparison shows a gap. A failed read retains the earlier evidence. FinOpsDeck uses the authenticated connection to establish scope and keeps connections separate. [OpenRouter comparison evidence](audits/openrouter.md#openrouter-credit-spend-comparison)

OpenRouter `comparisons[].services.items` uses `provider/<encoded name>` IDs, with `provider_name` as the label. `comparisons[].resources.items` uses `model/<encoded permaslug>` IDs, with `model_permaslug` as the label. Each ID encodes its suffix with `encodeURIComponent`. The optional `openRouterProviderCoverage` and `openRouterModelCoverage` fields describe the two breakdowns independently. `complete` means every daily breakdown reconciles to its saved USD amount. `unavailable` means matching detail is missing or unverified, and `too_many` means a report limit prevents the breakdown. The affected item list is empty and its residual retains the amount. The optional `openRouterProjectCoverage` reports whether saved allocation rules could be evaluated and returned within limits. If allocation detail is unavailable, the project residual does not establish unassigned spend. If the status fields exceed the remaining budget, they may also be omitted. Older eligible `openrouter/2` records can supply account amounts without model or provider detail. [OpenRouter comparison evidence](audits/openrouter.md#openrouter-credit-spend-comparison)

The response returns the entire report in `data` with its evaluation time in `meta.asOf`. Each currency has exact decimal totals for both windows and their difference when every day has an eligible recorded amount. Gaps show counts of observed days. Project, service, and resource breakdowns each reconcile independently to the currency total through their residual. Source amounts can be revised after publication. The report has no pagination.

Set `displayCurrency` to a supported uppercase currency code to add `data.fx` for complete series in other currencies. Its per-currency totals are expressed in the requested display currency. `constantRateDelta` and `fxEffect` sum exactly to its `delta`. `referenceDate` identifies the previous window's last charge date in `rates`. Each rate includes the charge date, selected rate date, multiplier and source. A series with a missing or older rate returns `missing_rate` and the affected dates. A report that exceeds the response budget can return `fx.state: too_many` or omit `fx` if the native report fills the budget. [Conversion rules](billing-coverage.md#cost-changes)

`GET /api/v1/health` reports this instance's UTC Queue reservation limit, reserves, reset time, and aggregate collection state.

## MCP

Use Streamable HTTP at `/mcp` in a client that supports a configured Bearer token. The server exposes `list_providers`, `list_connections`, `get_usage`, `get_quotas`, `get_costs`, `get_cost_changes`, `get_balances`, `get_forecast`, `get_alerts`, `get_project_costs`, `get_cost_history`, and `get_connection_health`. Call `get_project_costs` with `projectId`, `from`, and `to`. Call `get_cost_changes` with the REST endpoint's optional `provider`, `period`, `displayCurrency`, and `connectionId`. The connection parameter applies to Cloudflare, OpenAI, GitHub, and OpenRouter. Its structured result contains the same report in `data` and its evaluation time in `asOf`. Tools read stored provider data. An exchange-rate comparison can refresh the shared public ECB cache. Starting collections and changing account state require the authenticated application UI.

`get_cost_anomalies` mirrors the anomaly REST report. It accepts the same optional `provider`, `connectionId` for OCI or Cloudflare, and `date` for Cloudflare. It returns `data` and `asOf` in the structured result.

`get_forecast` accepts an optional `connectionId` UUID. It returns the same monthly forecast series in `data.rows` and the corresponding metadata in `data.periodStart`, `data.periodEnd`, `data.truncated`, `data.ociCoverage`, `data.openaiCoverage`, and `data.cloudflareCoverage`. `asOf` gives the UTC evaluation time.

`get_allowance_forecasts` and `get_balance_forecasts` mirror the forecast REST reports, including their optional `connectionId` filter, `data.rows`, `data.truncated`, and evaluation time in `asOf`. Allowance rows include `scopeId`, `scopeLabel`, and `unit` so clients can distinguish Reach orders and interpret email, row, and byte amounts. Wallet rows include `sampleTimeZone` for interpreting the billing sample and backtest dates.

`get_fixed_costs` mirrors the current-month fixed-cost REST report without input arguments.

Instances with a dedicated Workers KV binding also support OAuth through a preregistered public client. Follow the [MCP OAuth guide](mcp-oauth.md) to register a callback, request `mcp:read`, and approve the connection. The OAuth token grants access to MCP. A Settings access token grants read access to both REST and MCP.
