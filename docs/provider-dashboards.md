# Provider dashboards

## Overview and attention required

The Overview lists actions above the financial and collection details. Critical collection failures, budget alerts and exhausted allowances appear before warning-level items. The list includes eligible unresolved balance alerts, unacknowledged cost anomalies, approaching allowance limits, collection delays and upcoming unpaid contract renewals. Its links open the connection, exact alert or incident, allowance table, or contract. The overview shows eight items and can expand to 24. [Cost anomalies](billing-coverage.md#daily-cost-anomalies) · [Contract renewals](fixed-costs.md)

An allowance must come from an available, complete, actual free-tier or included-usage window. The alert rule settings determine the warning threshold. Collection freshness compares the latest saved collection time with two of the adapter's snapshot intervals. Paused and synthetic connections do not generate collection and allowance actions. Contract dates use the UTC schedule and include renewals through seven days from today, even across a month boundary.

The overview's UTC month card shows the billed and eligible reported components behind the collected total in each original currency. The same scope and overlap rules determine both the amounts and which providers or connections were included. An explicitly reported zero counts as coverage. A provider with one included connection is covered even if another of its connections is excluded. Estimated amounts and provider billing-cycle totals are shown separately. The monthly components and connection scope use one D1 read transaction. [Billing coverage](billing-coverage.md) · [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

The month-to-date comparison uses the opening days of the current and previous UTC months. The periods contain the same number of completed days and respect each source's publication lag. At the start of a month, OCI can have no eligible days while its latest charges are still being published. Comparison rows use the saved daily Anthropic or OCI account evidence in its original currency. The comparison requires an unambiguous connection and a value for every day on both sides of a reported currency. A zero remains a value. A complete pair has an exact signed difference. If the previous subtotal is positive, the percentage is rounded once to two decimal places, with ties rounded to even. The daily chart and its data table use the same evidence. Open the Costs comparison for coverage gaps and allocation details. [Cost changes](billing-coverage.md#cost-changes) · [OCI Cost Analysis](https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm)

The month-end section shows each eligible usage projection separately, together with its observed period. Monthly contracts have a separate original-currency summary of matched bills, scheduled amounts, and occurrences still requiring review. This includes manual contracts. A connection-level projection can include its matched and scheduled contract costs when the scope, currency, and reconciliation checks pass. Use the Costs forecast and Contracts screens to review source dates and reconciliation details. [Forecast coverage](billing-coverage.md) · [Contracts and fixed costs](fixed-costs.md)

## Connected dashboards

Open **Connected dashboards** from the sidebar. Each provider with a saved connection gets one dashboard link. Expand its connection count to see the individual connections, their status, and their last collection time. The dashboard opens across all saved connections for that provider, with a filter for an individual connection.

The first panel shows collected billed costs by billing currency. When a provider reports its own billing cycle, the panel leads with the latest cycle total and displays its start date and product breakdown. Cloudflare's cycle total covers metered usage charges. Fixed subscriptions and the final invoice use a separate data source. A cycle can start mid-month, so the calendar-month subtotal stays separate. [Cloudflare Billable Usage](https://developers.cloudflare.com/billing/manage/billable-usage/)

The UTC calendar-month subtotal uses the latest calendar-month snapshot where available and adds only subsequent daily charges. Collection preserves completed UTC charge days from Cloudflare's regular billing response. Coverage can be partial, particularly when days are missing. If no comparable subtotal or cycle is available, the dashboard shows the provider-reported amounts with their original dates or periods. Account costs and balances retain their own scope.

The resource list shows costs where the provider reports them at resource level. Open a resource to see its cost and charts together. A single Upstash Redis database reported by several connections counts once. Other resource identifiers stay scoped to their connection unless the provider supplies a verified shared identity. Charts are grouped by resource or by account, with additional pages for other scopes or metrics. The date range and metric group filter the charts independently of the cost summary.

The chart pager shows the current page and the total number of pages for the selected filters. Use the page numbers or the previous and next arrows to navigate without losing those filters.

Charts use the provider's reporting date for reported periods and the sample timestamp for current values. Where a provider revises a report, the chart shows the latest revision for that period. Cloudflare's account charts read completed UTC dates already saved in the cost ledger. They show the latest metered-usage partition for each date and currency, including older dates saved by routine collection. The readings table gives the precise decimal values and their chart dates. An observed zero remains a data point, negative revisions retain their sign, and dates without observations remain empty. Each card displays up to the latest 120 samples within the date range. Narrow the range to inspect an older portion of a dense series.

Each series keeps its resource, unit, currency, data quality, coverage, and source. A metric can appear in separate cards when these fields differ. Billing cycle cost cards include the start date so cycles for the same product are identifiable.

Storage is displayed in binary units such as 1 KiB for 1,024 bytes. Durations switch from milliseconds to seconds at 1,000 ms. Hover over a reading or open its chart table to see the original value. Usage has a dedicated quota section for paired usage and limits, with remaining allowance and reset time when available.

## Add or customize a dashboard

Every registered Provider gets a dashboard from its SDK metric definitions and manifest. Add the metric and its translations as described in the [Provider development guide](provider-development.md). Define its meaning, grain, scope, and history capability in the SDK contract. The dashboard uses these declarations when choosing cards and charts.

The default sections are Billing, Balance, Usage, Resources, and Limits. Sections with no declared metrics are omitted. Documented period totals and period costs with historical data default to bars. Gauges, balances, and cumulative counters default to lines. Period values without declared history default to points. Observations for a metric absent from the current registry appear under Other as points.

Declare an exception in the layout registry at `packages/providers/src/dashboard.ts`. The section list sets display order. `metricIds` places specific metrics at the start of a section in the given order. `serviceKeys` then assigns remaining metrics by SDK service, and the standard sections receive the rest. A stable section ID can use a different registered label, as Upstash does for its Redis section. Add any new label to the dashboard message catalog in every supported language.

The `charts` map accepts the registered renderer names `line`, `bar`, and `point`. The SDK rejects unknown metric or service keys, duplicate assignments, invalid sections, and unsupported chart types. The fallback for observations outside the registry reserves the `other` section ID. The Cloudflare, Upstash, and OpenRouter layouts show service grouping, metric ordering, and chart overrides respectively.

Run `node --test packages/providers/test/dashboard.test.ts` to verify the layouts cover every registered metric exactly once and retain its declared grain.
