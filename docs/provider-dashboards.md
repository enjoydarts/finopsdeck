# Provider dashboards

Open **Connected dashboards** from the sidebar. Each provider with a saved connection gets one card, with a dashboard link, status, and last collection time for each connection. Select a connection, date range and metric group. Opening the dashboard from a resource scopes it to that resource. The dashboard charts collected observations under their original scope.

Charts use the provider's reporting date for reported periods and the sample timestamp for current values. Where a provider revises a report, the chart shows the latest revision for that period. The readings table gives the precise decimal values and their chart dates. An observed zero remains a data point, negative corrections retain their sign, and dates without observations remain empty. Each card displays up to the latest 120 samples within the date range. Narrow the range to inspect an older portion of a dense series.

Each series keeps its resource, unit, currency, data quality, coverage, and source. A metric can appear in separate cards when these fields differ. This preserves the meaning of values such as monthly spend, lifetime counters, and storage snapshots.

Storage is displayed in binary units such as 1 KiB for 1,024 bytes. Durations switch from milliseconds to seconds at 1,000 ms. Hover over a reading or open its chart table to see the original value. Usage has a dedicated quota section for paired usage and limits, with remaining allowance and reset time when available.

## Add or customize a dashboard

Every registered Provider gets a dashboard from its SDK metric definitions and manifest. Add the metric and its translations as described in the [Provider development guide](provider-development.md). Define its meaning, grain, scope, and history capability in the SDK contract. The dashboard uses these declarations when choosing cards and charts.

The default sections are Billing, Balance, Usage, Resources, and Limits. Sections with no declared metrics are omitted. Documented period totals and period costs with historical data default to bars. Gauges, balances, and cumulative counters default to lines. Period values without declared history default to points. Observations for a metric absent from the current registry appear under Other as points.

Declare an exception in the layout registry at `packages/providers/src/dashboard.ts`. The section list sets display order. `metricIds` places specific metrics at the start of a section in the given order. `serviceKeys` then assigns remaining metrics by SDK service, and the standard sections receive the rest. A stable section ID can use a different registered label, as Upstash does for its Redis section. Add any new label to the dashboard message catalog in every supported language.

The `charts` map accepts the registered renderer names `line`, `bar`, and `point`. The SDK rejects unknown metric or service keys, duplicate assignments, invalid sections, and unsupported chart types. The fallback for observations outside the registry reserves the `other` section ID. The Cloudflare, Upstash, and OpenRouter layouts show service grouping, metric ordering, and chart overrides respectively.

Run `node --test packages/providers/test/dashboard.test.ts` to verify the layouts cover every registered metric exactly once and retain its declared grain.
