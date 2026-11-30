# Neon provider audit

Reviewed on 2026-11-30. Each connection selects one Neon organization. The dashboard shows project usage and limits in their original units. Charges to date and issued invoices are available through the Neon Console. [Monitor billing and usage](https://neon.com/docs/introduction/monitor-usage)

## Status and evidence

| Capability | Stage | Coverage |
| --- | --- | --- |
| Organization project inventory | Experimental | Tests cover discovery through the cursor, empty terminal pages, duplicate IDs, organization mismatch and upstream inventory timeouts. |
| Current usage and configured limits | Experimental | Project-detail fixtures cover billing-period counters, current storage and limits, including a successful zero and a denied history request. |
| Paid-plan daily consumption | Experimental | Fixtures exercise project filters, exact UTC days, reported zero, missing fields, precision and rate limits. A comparison with an eligible account's original daily readings remains open. |
| Billed cost, effective cost and balance | Planned | These endpoints supply usage quantities. FinOpsDeck emits no monetary observations or FOCUS cost records for Neon. |

At 11:31 UTC on November 30 the staging connection showed partial collection, `invalid_response` and no saved measurements. The staging database contained one inventory resource, an unset inventory-completion timestamp and no last successful collection. A terminal empty page with a cursor reproduces this failure before project details can run. The original upstream terminal response was unavailable, so the exact cause of that specific run remains unconfirmed.

## API contract

All reads use HTTPS at console.neon.tech with a Bearer API key. Personal keys inherit the user's access, organization keys cover one organization, and project-scoped keys cover one project. For account-wide discovery use an organization key or a personal key with access to the target projects. A personal key can look up organization IDs and plans with `GET /users/me/organizations`. The connection accepts the organization ID directly and always sends it on consumption reads. [API keys](https://neon.com/docs/manage/api-keys) · [Organization discovery](https://neon.com/docs/reference/api/users/get-current-user-organizations)

| Read-only endpoint | Inputs, response and collection scope |
| --- | --- |
| GET /api/v2/projects | FinOpsDeck requests four projects per page using org_id, limit and the previous pagination.cursor. Neon allows 1–400 per page. Only the project ID and name enter inventory. If unavailable_project_ids indicates a partial result, discovery fails before replacing prior inventory. An empty projects array ends pagination even when the response includes a cursor. [List projects](https://neon.com/docs/reference/api/projects/list-projects) · [Neon SDK pagination](https://github.com/neondatabase/neon-pkgs/blob/main/packages/sdk/src/neon/paginate.ts) |
| GET /api/v2/projects/{project_id} | Snapshot only. The adapter verifies project identity and checks the organization when returned. Current gauges cover synthetic storage and history retention. Billing-period counters cover CU-seconds, active seconds, CPU seconds, transfer bytes, bytes written and storage byte-hours when present. Project.settings.quota supplies configured limits. Zero in a configured quota removes the limit. [Project details](https://neon.com/docs/reference/api/projects/get-project) · [Project quotas](https://neon.com/platforms) |
| GET /api/v2/consumption_history/v2/projects | One request per batch with org_id, up to four explicit project_ids, all 20 requested metrics, granularity=daily and RFC 3339 from/to. The default response page size is 10, enough to cover the batch. The adapter checks project_id, timeframe_start/end and metric names under projects[].periods[].consumption[].metrics[]. [Consumption endpoint](https://neon.com/docs/reference/api/consumption/get-consumption-history-per-project-v2) · [Worked v2 response](https://neon.com/docs/guides/consumption-metrics) |

Neon supports daily consumption for the preceding 60 days, hourly for 168 hours and monthly for one year. History begins when an account upgrades to an eligible plan. The endpoint reference lists Launch, Scale, Agent, Business and Enterprise. FinOpsDeck requests only completed UTC days whose start is inside the retention window. Current project readings use provider billing-period boundaries when available. The Free plan can monitor approximate current usage with project details. The legacy consumption endpoint and branch-level history have different reporting scopes. [Consumption endpoint](https://neon.com/docs/reference/api/consumption/get-consumption-history-per-project-v2) · [Current usage on Free](https://neon.com/docs/introduction/usage-calculations) · [Legacy reports](https://neon.com/docs/guides/consumption-metrics-legacy)

## Dashboard and financial interpretation

The dashboard groups measured project counters under usage, gauges under resources and finite configured caps under limits. An explicit usage zero remains visible. Absent metrics remain absent. The provider can omit zero-valued consumption metrics. Optional snapshot limits identify a configured cap. A synthetic storage gauge and a per-branch storage cap have different scopes. [Dashboard definitions](../../packages/plugin-sdk/src/dashboard.ts) · [Consumption metrics](https://neon.com/docs/guides/consumption-metrics)

The daily API reports CU-seconds, byte-months, bytes, child branch-hours, capacity-microseconds, invocations and tokens. The upstream field named `extra_branches_month` measures all child branch-hours, including the allowance. For example, 12 child branches running for 24 hours produce 288 branch-hours. The dashboard displays 288 branch-hours. Migration 0025 corrects the unit on retained current and historical readings, preserving the exact numeric value. [Unit conversions and worked example](https://neon.com/docs/introduction/usage-calculations) · [Migration](../../packages/db/migrations/0025_neon_branch_hours.sql)

Neon applies plan allowances and rates to determine charges. Its branch billing calculation subtracts the included child branch-hours before converting the remainder to branch-months using 744 hours. Daily storage byte-months and project-detail storage byte-hours use separate conversions. AI Gateway token totals aggregate across models with different rates. These differences require plan, model and billing evidence before a dollar amount could be compared with the provider invoice. [Usage and cost calculations](https://neon.com/docs/introduction/usage-calculations) · [Plan pricing](https://neon.com/pricing)

## Failures and tests

Consumption reads share a limit of roughly 50 requests per minute per account. Data refreshes about every 15 minutes and the collector's minimum interval is 15 minutes. The general API limit is 700 requests per minute, with a 40 requests-per-second burst limit per route. Bounded resource reads preserve successful project observations and propagate the latest Retry-After deadline on a 429. The SDK enforces a per-request timeout and response-size limit. [Consumption polling](https://neon.com/docs/guides/consumption-metrics#consumption-polling) · [API limits](https://neon.com/docs/reference/api/key-concepts)

The consumption API documents 403 for plan ineligibility, 404 for an inaccessible organization and 406 for an unsupported precision or time range. An independently successful project-detail response can still populate current usage when the history endpoint is denied. The adapter propagates errors through source status, so a failure cannot be recorded as zero usage. [Endpoint errors](https://neon.com/docs/reference/api/consumption/get-consumption-history-per-project-v2) · [Account and migration tests](../../packages/providers/test/neon-account.test.ts) · [Unit and permission tests](../../packages/providers/test/platform-finops.test.ts)
