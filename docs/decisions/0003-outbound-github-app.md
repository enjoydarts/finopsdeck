# Outbound GitHub App installations

FinOpsDeck uses an organization-owned private GitHub App to read metered usage, AI-credit usage and spend budgets. An organization owner registers the app from FinOpsDeck's manifest and installs it in the same organization. The app requests organization Administration read access. It subscribes to no events and has its webhook disabled.

The registration and installation callbacks use the setup origin over HTTPS and separate one-time states bound to the administrator session. The installation callback verifies the app, installation, immutable organization ID, read permissions and access to at least one usage report before activating the connection. FinOpsDeck encrypts the private key. A snapshot or historical collection mints a fresh scoped installation token with a short-lived JWT and uses the shared read-only report decoders. The immutable organization ID identifies the metered cost in either collection mode.

GitHub's manifest registration requires a browser POST. A dedicated authenticated page allows only the fixed GitHub origin as a form destination. Disconnect removes the app credentials locally and gives the administrator a link to manage the installation on GitHub.

Fixture tests cover registration, installation, collecting with freshly minted tokens, invalid sessions, denied billing access and reconnecting. Real organization approval and billing access require an authorized GitHub organization for live verification.

[GitHub App manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) · [Installation state](https://docs.github.com/en/apps/sharing-github-apps/sharing-your-github-app) · [Organization usage and AI credit endpoints](https://docs.github.com/en/rest/billing/usage) · [Spend budgets](https://docs.github.com/en/rest/billing/budgets)
