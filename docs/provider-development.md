# Provider development

Each Provider defines its authentication fields, read endpoint, interval, metrics, and UI copy. Add the manifest and translations under `packages/providers/<provider>/`, then register the Provider alongside the existing entries in `packages/providers/src/`. The [translation guide](translation.md) explains the catalog checks.

1. Locate the current official reference for the read operation. Confirm its plan availability, credentials, scopes, rate limits, and cost.
2. Declare the exact origin and endpoint. Use the SDK HTTP wrapper for timeouts, request budgets, credentials, redirect policy, and response parsing.
3. Decode the documented fields into observations. Keep decimal and counter data as strings, retain the source currency and period, and preserve the distinction between a missing value and a reported zero.
4. Add synthetic response fixtures and tests for the success and failure cases. Run `pnpm test`, `pnpm lint`, and `pnpm typecheck`.
5. Document the evidence in the [provider matrix](provider-matrix.md). Advance the verification level after a successful authorized live read.

A Provider's visible name, authorisation fields, and metrics use its own translation namespace. Use synthetic fixtures for public test data.

Add the Provider's logo to `apps/web/static/provider-logos/` using its manifest ID as the filename and record its source in the [provider logo attribution](provider-logo-sources.md).
