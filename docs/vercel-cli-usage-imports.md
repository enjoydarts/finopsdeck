# Vercel CLI usage imports

Open **Costs → Invoice imports → Vercel CLI usage**, or follow the link on a Vercel dashboard. An owner or administrator can archive the JSON output of `vercel billing usage --json`. The archive is **Experimental**. It shows accrued cost before credits and discounts, usage in the CLI's native units, and any optional credit balance and breakdown. The existing FOCUS 1.3 connection remains the source for verified billing identity and billed amounts. [CLI output contract](https://vercel.com/docs/cli/usage) · [Vercel audit](audits/vercel.md)

## Obtain and archive a report

1. Sign in to Vercel CLI 65.11.0 or newer. Select the correct team, or pass its slug with `--scope`. Vercel documents Owner, Member, Developer, Security, Billing, and Enterprise Viewer access for its billing usage command. Eligibility also depends on the scope and requested period. [CLI roles and options](https://vercel.com/docs/cli/usage)
2. In Vercel, find the selected team's ID under **Settings → General → Team ID**. Record the ID separately from the JSON. The CLI includes a display name. For personal-account output with an available user ID, copy the account's own ID as supplied by Vercel. FinOpsDeck records the ID you declare. [Team ID](https://vercel.com/docs/accounts#find-your-team-id) · [Authenticated user](https://vercel.com/docs/rest-api/user/get-the-user)
3. Run the command and verify it exited successfully before uploading the resulting file.

   ```sh
   vercel billing usage --json --scope TEAM_SLUG > vercel-billing-usage.json
   ```

   To obtain a specific period, add `--since YYYY-MM-DD --until YYYY-MM-DD`. Date-only flags use America/Los_Angeles. The end date is inclusive on the command line and becomes the following Pacific midnight in the query. Optionally add one of `--breakdown daily|weekly|monthly` or `--group-by project|region`. Use a shorter range if your file exceeds the import limit. [Dates and breakdowns](https://vercel.com/docs/cli/usage)
4. Enter the ID and select the JSON file. Review the scope and reported total before confirming within 15 minutes in the same session. Open the saved report to inspect additional rows and any time, project or region detail supplied by the CLI. Administrators can download the original JSON and undo a batch.

If the CLI reports that costs are unavailable for the selected account or period, use Vercel's Usage dashboard to inspect available information. Hobby's plan documentation describes usage limits and the absence of a billing cycle. An unavailable report leaves FinOpsDeck with no monetary or allowance evidence for that period. Vercel offers a separate CSV export in its Pro dashboard. Its public documentation does not define a file schema for this importer. [CLI unavailable-report handling](https://github.com/vercel/vercel/blob/main/packages/cli/src/commands/usage/index.ts) · [Hobby plan](https://vercel.com/docs/plans/hobby) · [Pro dashboard export](https://vercel.com/changelog/new-usage-dashboard-for-pro-customers)

## Interpret the report

| Source | Interpretation |
| --- | --- |
| `totals.cost` and service `cost` | Reported accrued cost before credits and discounts. USD and legacy Managed Infrastructure Units (MIUs) retain their source denominations. MIUs are never converted to currency. |
| Service `quantity`, `unit`, `category` and `included` | Product-level quantities and native units, with the subscription or usage classification and the CLI's flat-rate flag. A missing unit stays unknown. The CLI can use a peak license count for subscription totals and emit zero when an input metric or sample is absent. Zero from this file alone cannot establish no upstream activity. |
| `creditBalance` | Active credit allocation, usage, remaining balance and optional cadence in the reported denomination. The CLI can omit this object and it omits it for custom date ranges. Active credits can span multiple billing cycles. They are not subtracted from the report total. |
| `breakdown` or `groupBy` | A distinct view on the same report. Period keys or grouping names come from the CLI. Project and region names are labels, and the data can include unattributed or global buckets. |

The importer preserves CLI numbers as decimal text. The CLI's own numeric rounding, period attribution and missing-value conventions occur before export. The report totals are displayed as supplied. No billed, effective or list amount is inferred from the gross figure, and overlapping reports are never summed. [CLI aggregation](https://github.com/vercel/vercel/blob/main/packages/cli/src/commands/usage/index.ts) · [JSON serialization](https://github.com/vercel/vercel/blob/main/packages/cli/src/commands/usage/output-json.ts)

The archive accepts one UTF-8 JSON file up to 128 KiB and 600 entries, including services and detail groups. The preview validates the structure, supported units and timezone-qualified range. Each saved record retains the original JSON, normalized values and a fingerprint. Reordering JSON members or equivalent rows does not create a second archive for the same declared scope. Undo clears the source and monetary detail while keeping a tombstone that prevents replay. There are no provider requests, new environment variables, scheduled jobs, or Queue messages. Workerd fixtures verify the authenticated workflow and isolation from invoice and FOCUS data. Live team output, Hobby availability and invoice reconciliation remain unverified. [Worker test](../apps/web/integration/vercel-cli-usage-import.test.mjs)

The normalized report is capped at 256 KiB. History reads up to 21 indexed entries at a time and the detail table displays up to 50 rows. In a local Node 26 run, decoding a 120,213-byte synthetic file with 600 service entries took 1.89 ms at the 95th percentile across 100 warm runs. This measures the decoder alone, excluding D1, authentication, preview sealing and rendering. [Workers CPU limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)
