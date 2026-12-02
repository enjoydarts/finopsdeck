# Inngest

**Planned for observed function runs. Billing and remaining plan allowance require a separate source.** Public specifications reviewed 2026-12-02. No organization, credentials, usage or invoice was accessed.

## What a connection could report

The beta REST operation `GET https://api.inngest.com/v2/runs` lists runs in the authenticated environment. An organization administrator can create a read-only API key limited to one environment. Use it as a bearer token. Bind observations to that environment and account, retain run ID, application/function identity, timestamps and status, and omit optional output expansions. A signing key or event-publishing key grants unnecessary capabilities. [List runs](https://api-docs.inngest.com/v2/runs/ListRuns) · [OpenAPI](https://api-docs.inngest.com/api-specs/v2.json) · [Scoped API keys](https://www.inngest.com/changelog/2026-10-06-scoped-access) · [Authentication](https://api-docs.inngest.com/authentication)

The unit is one distinct queued function run. Status can change after queuing. Inngest's published executions meter counts runs and steps. The Hobby plan lists 50,000 included executions and Pro lists one million. An environment's run count alone cannot establish consumed executions or remaining account allowance. Plan-specific history retention also limits backfill. The plan page distinguishes trace history from monthly billing periods. The reviewed REST and pricing sources specify neither a standalone price per list call nor an invoice, currency, credits or FOCUS export contract. Eligibility and retention on the target plan remain unverified. [Plans and execution counting](https://www.inngest.com/pricing) · [Platform limits](https://www.inngest.com/docs/durable-execution/limits)

## Collection and acceptance

Use bounded UTC windows and explicit `timeField=queuedAt`. Both `from` and `until` are inclusive. Assign each run to one half-open reporting window after reading. Use `limit` from 1 to 100 and follow `page.cursor` while `page.hasMore` is true. Upsert by account, environment and run ID. Re-read recent windows to capture status revisions. Cap work per sync, honor 429 retry timing when supplied, back off on transient errors and keep the last complete window on interrupted or looping cursors. Missing history before retention is unknown. A list read requires no invocation, event submission, replay or query POST. [REST schema](https://api-docs.inngest.com/api-specs/v2.json)

Fixtures should cover an inclusive boundary shared by two windows, duplicate pages, two environments, a queued run later completed, an incomplete page sequence and a retained window with zero runs. A consented comparison against the same environment and queue-time filter is still needed. Billing support requires an account-scoped meter or structured invoice sample with steps, adjustments, currency and billing periods.
