# Provider development

Each Provider defines its authentication fields, read endpoint, interval, metrics, and UI copy. Add the manifest and translations under `packages/providers/<provider>/`, then register the Provider alongside the existing entries in `packages/providers/src/`. The [translation guide](translation.md) explains the catalog checks.

1. Locate the current official reference for the read operation. Confirm its plan availability, credentials, scopes, rate limits, and cost.
2. Declare the exact origin and endpoint. Use the SDK HTTP wrapper for timeouts, request budgets, credentials, redirect policy, and response parsing.
3. Decode the documented fields into observations. Keep decimal and counter data as strings, retain the source currency and period, and preserve the distinction between a missing value and a reported zero.
4. Add synthetic response fixtures and tests for the success and failure cases. Run `pnpm test`, `pnpm lint`, and `pnpm typecheck`.
5. Document the evidence in the [provider matrix](provider-matrix.md). Advance the verification level after a successful authorized live read.

A Provider's visible name, authorisation fields, and metrics use its own translation namespace. Use synthetic fixtures for public test data.

## Connection setup disclosures

The connection wizard shows which capabilities the integration declares and the verification level of each one. The metric list uses the same SDK definitions as the dashboards. It includes the reporting interval, scope, and documented metric sources where available. The wizard shows the available authentication methods and localized credential instructions. Each browser authorization flow has its own instructions.

Declare documented plan, account and permission requirements in `ProviderContract.accessRequirements`. Each rule lists the affected capabilities, a translation key, an official HTTPS source and the review date. These conditions describe eligibility. Keep `verificationByCapability` and `verificationEvidence` based on actual fixture and live test evidence, and record the tested plan only when the live account establishes it. [Verification criteria](audits/README.md#verification-levels)

On an existing provider, the wizard shows each saved connection's current status, last observation, and any saved collection error. A previous observation can remain available after a later failure. The wizard reads this information from the database when opened. [Connected dashboards](provider-dashboards.md#connected-dashboards)

Add the Provider's logo to `apps/web/static/provider-logos/` using its manifest ID as the filename and record its source in the [provider logo attribution](provider-logo-sources.md).
