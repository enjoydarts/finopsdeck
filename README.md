<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/static/brand/logo-horizontal-reverse.svg">
  <img src="apps/web/static/brand/logo-horizontal.svg" alt="FinOpsDeck" width="255">
</picture>
</h1>

**Track what your cloud and API services cost, how much credit is left, and which quotas are running low.** FinOpsDeck is an open-source dashboard you host in your own Cloudflare account. It brings reports from cloud, AI, database and SaaS providers into one place, with the source, reporting period and original currency attached to each reading.

<!-- provider-coverage:start -->
The registry contains 100 external providers and 2,369 metric definitions. [Coverage and verification](docs/audits/README.md#registry-coverage)
<!-- provider-coverage:end -->

[Run locally](#run-locally) · [Documentation](docs/README.md) · [Provider coverage](docs/audits/README.md) · [MIT license](LICENSE)

[![FinOpsDeck overview showing collected costs, estimated spend, credit balances and the latest source observations](docs/screenshots/overview.webp)](docs/screenshots/overview.webp)

*All screenshots show the running application with fictional accounts and seeded sample data.*

## Run locally

From a clone of this repository, use **Node.js 26.12.1** and **pnpm 10.34.9**. The local Worker includes an emulated database and collection queue.

```sh
npm install --global pnpm@10.34.9
pnpm install --frozen-lockfile
pnpm setup:local
pnpm db:migrate:local
pnpm build
pnpm preview
```

1. Open [localhost:8787](http://localhost:8787). Use the setup token from `apps/web/.dev.vars` and the administrator access key from `.finopsdeck/local-admin-key`. Save the administrator key in your password manager.
2. Choose your language, time zone and display currency. Open the [synthetic fixture setup](http://localhost:8787/connections/new/fixture), give the connection a label and save it. This gives you a first reading without a provider account.
3. After the queue processes the connection, open **Connected dashboards** to inspect its latest observation. To add a real provider, its setup page lists the account data collected, required permissions and supported sign-in methods.

For a hosted instance, provision Workers, D1 and a Queue in your Cloudflare account, set your hostname and bootstrap secrets, then apply the database migrations and deploy. Scheduled collections run through Cron and Queues. [Deployment and operations](docs/operations.md)

## Find the source of a cost

Start with a provider, then select a connection, resource, date range or metric group. The charts below show a fictional OpenAI workload. Its daily cost, input tokens, output tokens and request count can be inspected together. Each chart includes its collection time and an expandable history of the readings.

[![Dark-mode OpenAI dashboard with four daily charts for cost, input tokens, output tokens and requests](docs/screenshots/provider-dashboard.webp)](docs/screenshots/provider-dashboard.webp)

FinOpsDeck keeps provider-reported charges, billed amounts, estimates and credit balances distinct. A monthly subscription price can appear as a quote, and an unavailable amount stays unknown. Providers differ in the history, account scope and billing fields they expose. Each provider audit lists the evidence for the individual capabilities. [Billing coverage](docs/billing-coverage.md) · [Provider audits](docs/audits/README.md)

| Choose an integration | Connect the right account |
| --- | --- |
| [![Provider catalog with category, capability, and authentication filters](docs/screenshots/catalog.webp)](docs/screenshots/catalog.webp) | [![Firecrawl setup showing the collected metrics and provider-hosted authorization option](docs/screenshots/connection-guide.webp)](docs/screenshots/connection-guide.webp) |
| Filter the catalog by capability or authentication method. Each card links to the provider’s official documentation. | Review the reporting permissions and account boundary. Supported integrations offer provider-hosted authorization. |

| Review connected services | Inspect the reported charges |
| --- | --- |
| [![Connected dashboards showing provider cards, connection state and recent charges](docs/screenshots/connected-dashboards.webp)](docs/screenshots/connected-dashboards.webp) | [![Costs page listing dated charge observations in their original currency](docs/screenshots/cost-reports.webp)](docs/screenshots/cost-reports.webp) |
| Open a service to compare its accounts and available resources. | Filter readings by date, import available history from a connection, or export the observations as CSV or JSON. |

## Track limits and allocate spend

A request allowance and a cash balance answer different questions. Usage shows the provider’s unit, utilization and reset time where available. In the example below, the email account has used 37,240 of its 50,000 monthly emails. Alerts can notify you when a quota or spending threshold is reached.

Projects let you split a connection’s cost by percentage and see the amount assigned to each team. Here, a $62.10 daily API charge is divided into $37.26 for Storefront and $24.84 for Research. The original charge and allocation date remain visible.

Record recurring contracts for subscriptions and domains. See monthly equivalents and payment dates in their original currencies, match verified bills, and opt in to renewal reminders. [Contracts and renewals](docs/fixed-costs.md)

Archive issued invoice totals and review native FOCUS, Azure, and Google Cloud billing exports in their original currencies. The native import history retains the source files for each confirmed batch. [Invoice imports](docs/invoice-imports.md) · [Azure exports](docs/azure-focus-imports.md) · [Google Cloud Standard](docs/google-cloud-billing-imports.md) · [Google Cloud FOCUS](docs/google-cloud-focus-imports.md)

| Usage and quotas | Project allocations |
| --- | --- |
| [![Two provider quota windows with used, remaining, utilization and reset time](docs/screenshots/usage-quotas.webp)](docs/screenshots/usage-quotas.webp) | [![Historical cost allocation showing the source charge and each project’s share](docs/screenshots/projects.webp)](docs/screenshots/projects.webp) |

## Use your data outside the dashboard

Create an expiring read-only token in **Settings** to query costs, usage, quotas and balances through `/api/v1`, or connect an MCP client at `/mcp`. REST and MCP read the observations already stored in your instance. Eligible daily usage charges can also support a current-month forecast. [REST and MCP guide](docs/api.md) · [OpenAPI contract](docs/openapi.json) · [MCP client authorization](docs/mcp-oauth.md)

The UI ships in ten languages and supports light, dark and system themes. Display-currency conversions use ECB reference rates. Provider credentials are encrypted. The workspace owner can invite admins and viewers to sign in with individual passkeys and choose their own display settings. [Team access](docs/team-access.md) · [Operations and security](docs/operations.md) · [Security policy](SECURITY.md)

## Contribute

Use `pnpm dev` for UI development and `pnpm preview` to exercise the built Worker and its queue. Run the repository checks from the root directory.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
```

[Contribution guide](CONTRIBUTING.md) · [Provider development](docs/provider-development.md) · [Translation maintenance](docs/translation.md) · [Implementation status](IMPLEMENTATION_STATUS.md)
