# FinOpsDeck

FinOpsDeck is a self-hosted dashboard for tracking API usage, quotas, balances, and costs across cloud and SaaS services. It runs in your Cloudflare account using Workers, D1, Queues, and Cron. The dashboard shows each observation's source, time, currency, and data quality.

## Run locally

Use Node.js 26.12.1 and pnpm 10.34.9.

```sh
npm install --global pnpm@10.34.9
pnpm install --frozen-lockfile
pnpm setup:local
pnpm db:migrate:local
pnpm build
pnpm preview
```

1. Open [http://localhost:8787](http://localhost:8787). The instance opens the initial setup screen. Keep using the same hostname for passkey registration and sign-in.
2. Enter the setup token from `apps/web/.dev.vars` and the administrator access key from `.finopsdeck/local-admin-key`. Save the access key in your password manager. Both files are excluded from Git.
3. Pick your language, time zone, and display currency. In **Connections**, add **Synthetic fixture** to verify collection without a provider account.
4. Return to the dashboard after the Queue processes the first job. Sample observations carry a synthetic label. You can export observations as CSV or JSON from the Usage or Costs screen.

`pnpm preview` runs the built Cloudflare Worker with local D1 and Queue bindings. `pnpm dev` runs the Vite UI development server. Use the built Worker when testing Queue consumption and scheduled collection. See the [operations guide](docs/operations.md) for local state and deployment details.

## Connect providers and read data

Select **Configure connection** in the provider catalog to open that provider's setup page. It shows the data FinOpsDeck collects, the menu steps and permissions for issuing credentials, and where to enter each value. A provider-hosted authorization option appears first when FinOpsDeck supports it. The application encrypts provider credentials and makes read-only collection requests. The [provider matrix](docs/provider-matrix.md) records endpoints, coverage and verification. The provider logos are [served from local assets](docs/provider-logo-sources.md).

Current coverage is 100 external providers and 957 metric definitions covering reported spending, usage, balances, and allowances. Historical import is available for 55 providers. See the [provider matrix](docs/provider-matrix.md) for coverage, retention, and verification details.

Supported account connections discover accessible databases, projects, clusters, or servers automatically. The [account scope guide](docs/account-scopes.md) explains the credential boundaries and supported discovery for each resource-based integration.

Open **Connected dashboards** from the sidebar to see each provider's current-month billed costs and resource breakdown. Open a resource to see its costs and charts, or filter charts by date range and metric group. [Provider dashboards](docs/provider-dashboards.md)

Use **Projects** to assign a percentage of a connection's reported costs to a project. The app displays allocated and unallocated amounts for each source, currency, and reporting period. Date-range reports use the allocation rules in effect at the reporting cutoff.

Use **Costs** and **Usage** to filter measurements by reporting date. From a supported connection's detail page, use **Import history** to request past reports. Available dates and metrics depend on the provider, plan, and credential. **Costs** also shows the current UTC month's projected Anthropic API usage charges when enough complete daily data is available.

Use **Alerts → Rules** to set quota and spending thresholds. The DigitalOcean setup page offers read-only Accounts MCP OAuth. The GitHub setup page guides an organization owner through installing a private GitHub App for AI-credit billing. See the [operations guide](docs/operations.md) for setup and permissions.

Use **Settings** to change the language, time zone, or display currency independently. The app automatically fetches ECB reference rates when a view needs a display conversion. Use the theme control to choose system, light, or dark for this browser. Language auto-detection follows the browser until you make a selection. The UI ships in English, Japanese, Simplified Chinese, Traditional Chinese, Spanish, Italian, French, German, Korean, and Portuguese.

Enroll a passkey from **Settings → Passkeys**. Keep your administrator access key for recovery and for confirming changes to passkeys.

To connect an API or MCP client, create an expiring read-only access token in **Settings**. Save it when it is shown and send it in the `Authorization: Bearer` header. REST endpoints are under `/api/v1` and the MCP endpoint is `/mcp`. An instance with a dedicated Workers KV binding can also [authorize preregistered MCP clients with OAuth](docs/mcp-oauth.md). See [API and MCP usage](docs/api.md).

## Deploy to your Cloudflare account

The Worker requires a D1 database, a Queue, and two bootstrap secrets. Provider credentials and display settings are entered in the dashboard. Follow the [operations guide](docs/operations.md) to provision the resources, configure a hostname, apply migrations, and deploy.

## Development

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
```

- [Implementation status](IMPLEMENTATION_STATUS.md)
- [Contributing](CONTRIBUTING.md)
- [Provider development](docs/provider-development.md)
- [Translation maintenance](docs/translation.md)
- [Security policy](SECURITY.md)
- [MIT License](LICENSE)
