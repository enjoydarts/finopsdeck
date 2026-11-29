# Security

Report a vulnerability privately through [GitHub Security Advisories](https://github.com/enjoydarts/finopsdeck/security/advisories/new). Include the affected commit, the behavior you observed, and steps to reproduce it with synthetic data. Keep credentials and account data out of reports.

An instance has one administrator. Initial setup requires a strong token. The administrator access key and read-only client tokens are stored as hashes. Passkey challenges expire after five minutes and are consumed by a single verification attempt. FinOpsDeck verifies the configured origin, relying party, and user verification. Adding and revoking passkeys requires the administrator access key. Provider credentials are encrypted with AES-GCM before storage in D1. Each credential envelope is bound to its connection. Browser changes require same-origin requests, and the application uses HTTP-only cookies.

Provider adapters use fixed official endpoints and read-only calls. Review [provider permissions and limits](docs/provider-matrix.md) when adding an account. See [operations](docs/operations.md) for setup and key storage.
