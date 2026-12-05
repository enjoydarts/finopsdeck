# Scheduled reports

Open **Alerts → Notification channels** and enable a Slack or Discord destination. Configure daily, weekly, and monthly reports independently under **Scheduled reports**. Each schedule has its own time zone and severity filter. Muting keeps the preferences and cancels queued deliveries for that schedule. Reports start off. [Slack incoming webhooks](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/) · [Discord Execute Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)

## Reporting periods

The collector's existing five-minute schedule queues a report after the selected local day, Monday-start week, or calendar month closes. Under load, work is deferred to a later run. Enabling or resuming a schedule starts at the next boundary. After downtime, a due schedule catches up to the latest completed period. Reports are sent to the destinations enabled when the report is queued. A pending delivery holds back the next report of that cadence for all its destinations. Changing a schedule or replacing a destination invalidates its pending deliveries.

The event summary counts events recorded during the closed local period. All-events reports include collection failures, cost anomalies, budget alerts, allowance alerts, and low-balance alerts. They also show upcoming unpaid renewals in a separate seven-day UTC window. Critical-only reports include collection failures, budget alerts, and allowance alerts at 100%. A capped count is labeled as a minimum. [Contract renewals](fixed-costs.md) · [Cost anomalies](billing-coverage.md#daily-cost-anomalies)

The cost section shows original-currency amounts and the number of days with eligible observations. A billing day belongs to the report when it closes after the start and at or before the end of the schedule’s local period. OCI, Anthropic, OpenAI and OpenRouter close on UTC dates. Vercel closes on `America/Los_Angeles` dates, including daylight-saving transitions. Each added source shows its own date range and monetary basis. [Cost evidence coverage](billing-coverage.md)

| Source | Amount |
| --- | --- |
| OCI and Anthropic | Eligible native amounts from OCI Cost Analysis and Anthropic Cost Analytics. |
| OpenAI | Organization Costs API amounts supported by a saved receipt observed at least 24 hours after the UTC charge day closed. |
| OpenRouter | USD credit usage with a matching Activity receipt and ledger entry. Credits purchased, remaining balance and external BYOK spending are outside this amount. |
| Vercel | USD FOCUS `BilledCost` for one organization or directly billed team based on validated daily records. The issued invoice remains the source for the payable amount. |

A reported zero counts as an observed amount. If some days are missing, the subtotal covers the listed observed days only. A recent OpenAI day can still be unavailable when a daily digest is generated. A newer withdrawal withholds the affected date. Multiple saved connections for the same added source require a scoped view in FinOpsDeck, so the scheduled report withholds that source’s amount. Amounts in different original currencies and on different cost bases stay separate. [OpenAI Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) · [OpenRouter Activity API](https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint) · [Vercel billing charges](https://vercel.com/docs/rest-api/billing/list-focus-billing-charges)

The report captures the evidence available at generation time and retries the same snapshot. Existing queued reports keep their previous format. If the Worker is rolled back to a version that predates the additional sources, it can still deliver the original cost section and event summary from queued reports.

## Delivery and operations

FinOpsDeck uses encrypted Slack and Discord URL credentials, the existing outbound host restrictions, and HTTPS with redirects forbidden. Managed incoming webhooks use URL tokens. The services' execute endpoints do not offer a receiver-verified FinOpsDeck payload signature or a caller-supplied delivery key. The outbox prevents duplicate generation and retries explicit HTTP 429 responses using the service's Retry-After delay and bounded backoff. Lost responses, server errors, and expired active send leases are recorded as unconfirmed. A network failure after acceptance cannot be resolved reliably from these endpoints. [Slack rate limits](https://docs.slack.dev/apis/web-api/rate-limits/) · [Discord rate limits](https://docs.discord.com/developers/topics/rate-limits)

The scheduler adds one configuration lookup to its existing housekeeping batch. At most one due report is built per eligible Cron invocation. Extra costs use one bounded connection lookup and at most one ledger reader for each additional source that has saved connections and a closed reporting day. When eight or more connections are due for collection, the scheduler leaves the report due for a later invocation to preserve capacity for collection and notifications. The stored snapshot is capped at 8 KiB with at most one pending delivery per channel and cadence. Three cadences and two enabled channels can generate up to six pending deliveries. Provider API calls, FX refreshes, new Workers triggers and Queue operations are unnecessary. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)

Scheduled reports use synthetic test inputs and mocked Slack or Discord responses for verification. Live webhook delivery, verifiable signed delivery to third-party receivers, email, and cost coverage for other providers remain open.
