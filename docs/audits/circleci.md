# CircleCI provider audit

Reviewed December 1, 2026. **Experimental.** CircleCI Cloud organization and project Insights were checked against the public API contract and synthetic responses. Reconciliation with a real organization's Plan Usage, plan allowances or invoice remains pending. [CircleCI API v2](https://circleci.com/docs/api/v2/) · [Collector tests](../../packages/providers/test/circleci.test.ts)

| Capability | Verification | Source and scope |
| --- | --- | --- |
| Workflow and estimated credit usage | Experimental | One authorized organization and the project rows returned in its rolling Insights summary. |
| Project visibility | Experimental | The project list provided by the Insights summary and the individual projects with measurements. The token's access defines coverage. |
| Dated historical usage exports | Planned | CircleCI Usage API exports are asynchronous. Insights charts retain the rolling snapshots that FinOpsDeck has observed. |
| Invoice amounts, prepaid balances, contract pricing, plan allowances and native FOCUS | Planned | The supported Cloud routes in this integration provide identity and operational usage. Plan Usage and billing are separate surfaces. |

## Access and API reads

Create a personal API token from CircleCI User Settings → Personal API Tokens. Use an account with access to the organization and all projects you need to monitor. In the organization connection, enter the prefix and name or ID from the organization slug displayed by CircleCI. For example, enter `gh` and the organization name as two fields for an organization with that prefix. A native `circleci/<UUID>` slug uses the CircleCI organization ID. The same token goes in the bearer header for both reads. A personal token also inherits the user's wider privileges. [Managing API tokens](https://circleci.com/docs/guides/toolkit/managing-api-tokens/) · [Organization and project slugs](https://circleci.com/docs/guides/toolkit/api-developers-guide/)

| Source | Request and response |
| --- | --- |
| `circleci-organization` | `GET /api/v2/organization/{org-slug-or-id}`. Verify the returned UUID and slug against the requested organization. For a native UUID connection, its UUID has to match. Legacy GitHub and Bitbucket slugs also match the provider's VCS type. |
| `circleci-org-insights` | `GET /api/v2/insights/{org-slug}/summary?reporting-window=last-30-days`. Read `org_data.metrics` and `org_data.trends` for the validated organization. |
| `circleci-project-insights` | The same summary response supplies `org_project_data` and nullable `all_projects`. Validate each project identity, detect duplicate names and check measured projects against the returned list when supplied. An empty project list is distinct from an unavailable list. |

FinOpsDeck keeps the organization report and project reports separate. A project listed without a measurement receives no invented usage. The organization total overlaps the project measurements, which is why they are shown by scope. Identity and Insights use two fixed HTTPS GET paths at `circleci.com`. These reads have no page cursor. [Organization lookup](https://circleci.com/docs/api/v2/#operation/getOrganization) · [Organization Insights](https://circleci.com/docs/api/v2/#operation/getOrgSummaryData)

## Units and time

The provider reports total workflow runs, aggregate duration in seconds, a success ratio and estimated credits. Organization throughput is runs per day. Displayed percentages are source ratios multiplied by 100. Trend ratios describe the current window as a percentage of the preceding window, so 100% represents an unchanged value. The API's `-1` trend sentinel is unbounded, and the connector leaves its numeric trend missing. Credits and their trends have estimated quality. A zero reported value remains zero. [Insights glossary](https://circleci.com/docs/guides/insights/insights-glossary/) · [Organization Insights](https://circleci.com/docs/api/v2/#operation/getOrgSummaryData)

The 30-day window is relative to the provider's Insights service. This response does not echo exact timestamps or a billing timezone. Store the receipt time and preserve the rolling series as snapshots. Contract windows, posted amounts, original billing currency, taxes, refunds and billed amounts require their own source evidence. Insights credit quantities create no FOCUS-aligned cost rows and leave all standard financial axes unsupported. [Insights and Usage API](https://support.circleci.com/en/articles/15090752-usage-api-vs-insights) · [Plan Usage](https://circleci.com/docs/guides/about-circleci/introduction-to-the-circleci-web-app/)

## Failure behavior

The SDK checks request origin, status, JSON shape, explicit partial markers, finite quantities, identity and completeness independently. Failed identity keeps previous readings under their known organization UUID. A malformed project portion can fail independently while the valid organization report is stored. A nullable project list does not establish a count. The tests cover true zeroes, the unbounded trend sentinel, missing, malformed and duplicate data, contradictory scope, supported slugs, HTTP 206 and rate limiting. Verified numeric per-endpoint limits for these two reads are unavailable in the reference. FinOpsDeck relies on normalized upstream errors and respects `Retry-After` when supplied. [API v2 authentication and response statuses](https://circleci.com/docs/api/v2/)

## Usage exports and plan data

The public Usage API provides project and job-level operational credit data. CircleCI documents up to 13 months of history and 32 days per export, with up to 100 MB across multiple downloaded CSV files. Its creation route uses an asynchronous POST limited to ten creations per organization per day and the result route limits reads to ten per minute. Safe unattended importing requires durable job and retry state, reconciliation of all files and a verified destination for the temporary downloads. The public response contract supplies download URLs without a fixed origin for those URLs, and the create contract offers no replay guarantee after a timeout. The automatic export, per-plan entitlements and invoice support remain **Planned**. [Usage export API](https://circleci.com/docs/api/v3/usage.md) · [API v3 retry conventions](https://circleci.com/docs/api/v3/conventions.md)
