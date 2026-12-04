# Operations

## Local Worker

The commands in the [README](../README.md) use Wrangler's local D1 and Queue emulators. State lives under `apps/web/.wrangler/state`. Use the same working directory and state when running the local migration and preview commands. During preview you can exercise Cron using `curl http://127.0.0.1:8787/cdn-cgi/local/scheduled`. The real Cloudflare schedule runs every five minutes.

`pnpm setup:local` creates the two runtime secrets and an administrator access key for local setup. It preserves existing files. The initial setup page accepts the token only until one administrator has registered. Use Settings for language, time zone, currency, and read-only client tokens.

## Deploy your instance

1. Run `pnpm install --frozen-lockfile` and authenticate Wrangler with your Cloudflare account.
2. Provision a D1 database and Queue with Wrangler. Open `apps/web/wrangler.jsonc` and replace the database ID, database name, and Queue names in both producer and consumer bindings. Pick a Worker name unique to your account.
3. Set a Cloudflare Workers custom domain in Wrangler. Use a hostname in an active zone you manage and keep the same hostname for setup and subsequent use.
4. Create a local secrets JSON file with the `SETUP_TOKEN` and `DATA_ENCRYPTION_KEY_V1` keys. Generate a distinct value for each key with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`. Protect the file and keep it outside Git.
5. Run the following from the repository root, using your own secrets path.

   ```sh
   pnpm run db:migrate:remote
   pnpm build
   pnpm run deploy --dry-run
   pnpm run deploy --secrets-file /path/to/private-secrets.json
   ```

6. Check `/healthz` for `{"ok":true}`. Open the configured hostname and use the setup token and a separately generated administrator access key to register. Verify the synthetic connection before connecting an external provider.

Under **Settings → Diagnostics**, set a daily Queue reservation limit from 0 to 6,000 operations. The initial limit is 6,000 per UTC day. FinOpsDeck reserves 12 operations per collection, including possible retries. Reservations stay charged for the UTC day if a send reports an error. Ready connections wait when fewer than 12 operations remain. They can resume after a limit increase or the UTC reset.

An instance supports up to 200 saved connections, including the demonstration connection. The queue reservation limit still applies across all connections.

Diagnostics shows eligible connections, active collection leases, pauses, and the latest completed collection. Its Queue estimate covers this instance. Cloudflare quotas apply across all instances in the account. An administrator or a Settings read token can read those aggregates from `GET /api/v1/health`.

## Local capacity check

A local Wrangler Worker served 50 synthetic connections and 100 distinct metric IDs with one observation per series per hour for 365 days. The 876,000 observations and their indexes occupied 439,037,952 bytes of local SQLite storage. Eight sequential, authenticated loopback requests were measured for each route, from request to receipt of the full body. The overview took 19 ms at the median and 33 ms at the slowest. A 30-day project cost page took 103 ms at the median and 106 ms at the slowest.

Cloudflare currently limits each Free D1 database to 500 MB. The measured data set leaves limited space for additional metrics or longer history. With the initial reservation limit, the scheduler can reserve 500 collections per UTC day. Fifty hourly connections would request 1,200 collections per day, so the queue budget would defer some rounds. Hosted Worker CPU time, D1 database size and row counts, and account-level Queue operations still need separate measurement on the Free plan. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

New collections retain the first snapshot of each UTC day and later changes in value or metadata. Exact repeats of gauges, balances, limits, explicitly windowed totals, and closed costs update current freshness without adding a history row. Counters, late samples, and active or unwindowed costs retain their observation timestamps.

In a separate matched SQLite test with 876,000 hourly attempts for 100 stable closed-cost series, this reduced history from 876,000 rows to 36,500. Allocated database pages fell from 738.5 MB to 30.9 MB. Savings depend on how often the provider changes a value, report, or source timestamp.

## Project cost history

In **Projects**, choose an inclusive UTC date range of up to 366 days. An ended billing period uses its last included instant for attribution, even when a provider reports it later. A period still in progress uses the observation instant. The report picks the latest available revision for a source and billing period and calculates shares in the original currency. Rules begin recording when the history migration is applied. Observations before a rule starts are unassigned.

## Display currency

The overview, usage, and cost tables automatically retrieve ECB reference rates when they need to convert an observation. The worker caches a 90-day feed and rechecks it on display after 15 minutes. The ECB publishes rates on working days. The table includes the rate date and source alongside the display equivalent. Graphs and exports use source currencies. [ECB reference rates](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html)

For an ended reporting period, the rate date follows its last included UTC day. During an active period, it follows the UTC observation date. The app chooses the latest matching date at or before that day and labels earlier rates. ECB cross rates use both currencies' EUR rates on the same date. If an ECB lookup fails, the app can use the last cached rate or show the original currency.

**Settings → Exchange rates** supports optional manual entries for unsupported currency pairs and dates. The app uses a manual entry if both sources cover the same date. Enter target units per source unit and record the reference source.

## Monthly usage forecast

Open **Costs** without a date filter to see the current UTC month's usage projections. The application keeps each connection, metric, resource, and source currency separate. It needs a run of at least three complete days from the start of the month. Missing or incomplete days suppress the projection. An upstream reporting lag of up to one day is allowed and the table shows the last included UTC day.

Anthropic's API usage cost is the initial supported series. The projection covers the discounted usage that the API reports before credits. Fixed charges billed separately, including Priority Tier commitments, remain outside the calculation. [Anthropic cost analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api)

## Connection alerts

Open **Alerts → Notification channels** to configure a Slack or Discord incoming webhook. Enable a destination to receive new connection-failure alerts. URLs are encrypted before storage, and `Queue test notification` requests an example delivery. A test is limited to one per five minutes per channel.

Cron processes up to three queued deliveries per tick. A transient failure is retried at intervals of five, fifteen and sixty minutes, for at most four attempts. An invalid webhook disables its destination until you replace the URL. Disabling, replacing, or removing a destination cancels its queued deliveries. An HTTP request already in flight can still complete. Retries can send a duplicate when a response is lost.

See the official [Slack incoming webhooks guide](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/) and [Discord webhook reference](https://docs.discord.com/developers/resources/webhook#execute-webhook).

Configure daily, weekly or monthly reports with individual time zones, severity filters and mute settings on the same page. [Scheduled reports](scheduled-reports.md)

## Repair provider collection

Open **Connections** and select the affected connection to see its last collection result. A scheduled retry time is the earliest point the collector will try again. The next scheduler run may happen later.

**Anthropic.** Scheduled collection rechecks the last 31 complete UTC days for late exports. Use **Import history** on the connection page for older supported dates. If report access is denied, open **Replace Anthropic API key** on that connection. Choose a key for the organization you intend to monitor.

- **Claude Console, personal or service account key.** Open **API keys → Create key** and set **Scope** to **Organization**. The user or service account that owns the key must be allowed to read the organization’s usage and cost reports. Workspace-scoped keys cannot read them. [API keys settings](https://platform.claude.com/settings/keys) · [Key scope](https://platform.claude.com/docs/en/manage-claude/api-keys#scope) · [Report authentication](https://platform.claude.com/docs/en/manage-claude/usage-cost-api#authentication)
- **Claude Console, dedicated Admin API key.** An organization admin can create one on the **Admin keys** settings page. If that menu is missing, the **API keys** route above also supports reporting for an authorized identity. [Admin keys settings](https://platform.claude.com/settings/admin-keys) · [Admin key documentation](https://platform.claude.com/docs/en/manage-claude/admin-api-keys)
- **Claude Enterprise.** In claude.ai, the primary owner opens **Organization settings → API**, enables the Analytics API and creates a key with `read:analytics`. [Enterprise Analytics access](https://platform.claude.com/docs/en/manage-claude/analytics-api#get-access-to-the-claude-enterprise-analytics-api)

FinOpsDeck verifies access by requesting both usage and cost reports before saving the replacement. A connection with existing readings also requires both keys to identify the same organization. [Anthropic report coverage](audits/anthropic.md)

**OpenAI.** Usage reports collected before a throttled costs report remain available. The collector resumes the interrupted report using the original UTC range and honors the provider’s retry deadline. A reported spending or credit limit appears separately from a temporary throttle. Review billing and usage limits in the affected organization’s OpenAI API Platform settings when that error is shown. [OpenAI report coverage](audits/openai.md) · [OpenAI error codes](https://developers.openai.com/api/docs/guides/error-codes)

## Balance thresholds

Open **Alerts → Balance rules** and choose an observed balance and threshold in its original currency. One rule can be saved for each connection. An alert opens at or below its threshold and rearms after a later observation exceeds 105% of the threshold. A zero threshold rearms on a positive balance. When a provider omits a sample, its previous alert state is preserved.

Sharing the observed balance and threshold with Slack or Discord requires enabling notifications on that balance rule. Changing or removing the rule resolves its old episode and cancels queued delivery.

## Quota and cost alerts

Open **Alerts → Rules** to set quota thresholds and monthly budgets. The default quota thresholds are 70%, 90%, and 100%. The Resend, ElevenLabs, and MailerSend quota checks require a matching upstream reset, measurement scope, and unit. A monthly budget uses a single observed cost series in its source currency. Daily costs need a complete sequence from the start of the UTC month.

Alert history records the affected metric, time window, and threshold. Rule and per-channel choices control which values are sent to Slack and Discord.

## DigitalOcean sign-in

Select DigitalOcean under **Connections** and use its OAuth option to grant `billing:read` for the team you want to monitor. DigitalOcean requires a public HTTPS callback at your instance's setup origin. This transport uses the official read-only Accounts MCP tool to collect the account balance and month-to-date usage. See the [connection decision record](decisions/0002-outbound-digitalocean.md) for fixture coverage and current live verification.

## GitHub organization installation

1. Open the GitHub setup page and enter the organization slug. Use the HTTPS origin where you originally set up FinOpsDeck.
2. Select **Authorize with GitHub**, then **Continue to GitHub**. As an organization owner, create the private app and install it in the same organization. The app requests organization **Administration** read access for the AI-credit usage report. You can limit the installation's repository selection in GitHub.
3. After GitHub returns you to FinOpsDeck, confirm the connection and its collection status. Organization-billed AI credits appear under **Costs** as data becomes available.

If you disconnect or replace the installation, use the link in FinOpsDeck to manage the old app installation in GitHub. The GitHub setup page also shows how to issue a fine-grained personal access token as an alternative. [GitHub App registration](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) · [Organization AI credit report](https://docs.github.com/en/rest/billing/usage#get-billing-ai-credit-usage-report-for-an-organization)

## Backups and upgrades

Before an upgrade, export D1 from Wrangler and store the backup separately from the credential encryption key. The key must be available to decrypt the connection credentials after restoration. The current export endpoints produce observation data for analysis. To back up complete instance state, use the D1 export command.

Test upgrades and restoration against a separate D1 database. Apply migrations against the intended database before serving the matching Worker build. Check the schema, then exercise setup or sign-in, connection details, and collection. Cloudflare's Worker code rollback operates separately from database rollback.

Apply migrations through `0107` and serve a Worker that supports [installation recovery authority](team-access.md#transfer-installation-recovery-authority) before performing the first transfer. After transfer, use a compatible Worker for recovery and rollback. Sign-in through the legacy session store requires the current installation generation, and the original setup access key has been retired. Keep the current installation recovery key with the owner responsible for recovery.

For a restore rehearsal, import the SQL export into a new, empty test database using `wrangler d1 execute`. First restore into local SQLite or local D1 and run `PRAGMA integrity_check` and `PRAGMA foreign_key_check`. Confirm the expected migration level and administrator record. Use the matching Worker build and original credential encryption key only in an isolated test instance. Start with the synthetic connection. In a local rehearsal, the original key decrypted the restored synthetic credential envelope and the restored administrator hash matched. If you enabled MCP OAuth, plan separately for the KV grants or have clients authorize again.

See [D1 imports and exports](https://developers.cloudflare.com/d1/best-practices/import-export-data/) and [Workers custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
