# Contributing to FinOpsDeck

Use Node.js 26.12.1 and pnpm 10.34.9, as pinned in the repository. Install the workspace dependencies from the repository root.

~~~sh
pnpm install --frozen-lockfile
~~~

Follow the local setup in the README to create a disposable instance. Use the synthetic provider to exercise setup, preferences, collection, and the dashboard with your local D1 database. [Local setup](README.md)

## Before opening a pull request

- Explain the user-visible change and how you verified it. Include any runtime or provider behavior you could only exercise with fixtures.
- Update the relevant tests, migrations, and documentation in the same pull request. For a migration, exercise initialization and upgrades from existing local data where applicable.
- Include all ten translations for new or changed interface and provider text. [Translation maintenance](docs/translation.md)
- Keep credentials, account and request identifiers, and raw provider responses out of commits, fixtures, logs, screenshots, and public issue reports. Use synthetic data or fixtures that you have checked for identifying details. [Reporting security issues](SECURITY.md)

Run the following checks from the repository root.

~~~sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
~~~

## Provider changes

Register provider and metric contracts through `packages/plugin-sdk/` and the built-in catalog in `packages/providers/`. Keep collection read-only and use the supported source units, decimal strings, observation times, and coverage fields. Test missing values, access errors, rate limits, and response shape changes wherever they affect the adapter. Keep transport fixtures deterministic.

Use the provider data contracts for billing, usage, and quotas. Discover accessible resources from the provider's account or tenant credential when its API supports discovery. Keep account totals separate from resource observations and document narrower credential boundaries. [Provider data contracts](docs/decisions/0004-provider-data-contracts.md) · [Account coverage](docs/account-scopes.md)

Document the official endpoint, authentication and read permissions, plan restrictions, billing or quota boundaries, and metric verification status in the provider matrix. Mark a metric live verified after it has returned useful data through an authorized connection, and record the tested scope and date without including account details. [Provider matrix](docs/provider-matrix.md)
