# Google Cloud FOCUS usage cost imports

Open **Costs → Invoice imports → Google Cloud FOCUS** to archive a complete BigQuery result for one directly billed Cloud Billing account and one UTC billing month. The input comes from Google's native FOCUS usage cost export, a Preview offering. Google publishes conformance gaps, including the absence of invoice IDs. FinOpsDeck validates the supported Google export fields and preserves the uploaded original files. [Google schema and conformance gaps](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/focus-export)

## Download one complete query result

If the export is disabled, open **Billing → Billing export** in the Google Cloud console, select the billing account, and choose **Enable FOCUS export** on the BigQuery tab. Select a project linked to that account, enable the BigQuery API if prompted, and choose a data location before saving. Google lists the Billing Account Costs Manager or Administrator role on the account and Project IAM Admin and BigQuery Admin roles on the project for this setup. The linked dataset is managed by Google. [Enable the export and configure permissions](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-focus-setup)

1. In BigQuery, locate the `gcp_billing_export_focus_…` table in the Google-provided `gcp_billing_immutable_…` dataset. Use access that covers the full directly billed account and all its projects. The query project needs `bigquery.jobs.create`, and the operator needs read access to the table. Review the estimated bytes before running the query. BigQuery queries can incur charges. Initial backfill depends on the dataset location, and Google's supplied data has a two-year retention period. [FOCUS export setup, permissions, and limitations](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-focus-setup) · [Query permissions and cost estimation](https://docs.cloud.google.com/bigquery/docs/running-queries)
2. Run one query that selects all rows for the account and exact billing period. Replace the example table, account, and both UTC boundaries. Keep the two billing period predicates and include every charge category. Charge timestamps can fall outside the billing month. The query returns the capture time once per row with `CURRENT_TIMESTAMP()`, whose value is shared by all rows in the statement. [Google billing period mapping](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/focus-export) · [BigQuery timestamp functions](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/timestamp_functions#current_timestamp)

   ```sql
   SELECT TO_JSON_STRING(t) AS line, CURRENT_TIMESTAMP() AS captured_at
   FROM `PROJECT.gcp_billing_immutable_123456_ABCDEF_123456_us.gcp_billing_export_focus_123456_ABCDEF_123456` AS t
   WHERE t.BillingAccountId = '123456-ABCDEF-123456'
     AND t.BillingPeriodStart = TIMESTAMP '2026-10-01 00:00:00+00'
     AND t.BillingPeriodEnd = TIMESTAMP '2026-11-01 00:00:00+00';
   ```

3. Record `captured_at` and the successful job's full `totalRows`. Save all rows from that same job as newline-delimited JSON, then unwrap the `line` string from each result row. Decode only the outer JSON to preserve decimal text and explicit nulls inside the native row. For a sharded result, perform the same extraction for each file and upload every part together. [JSON encoding](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/json_functions#to_json_string) · [Save query results](https://docs.cloud.google.com/bigquery/docs/writing-results#save-query-results) · [Full row count](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/getQueryResults)

   ```python
   import json
   from pathlib import Path

   with Path('query-results.json').open(encoding='utf-8-sig') as source:
       with Path('billing.ndjson').open('x', encoding='utf-8', newline='\n') as output:
           for result in source:
               if result.strip():
                   output.write(json.loads(result)['line'] + '\n')
   ```

## Preview, confirm, and undo

- Enter the account, invoice month, complete result row count, and capture timestamp from the same query. Upload every uncompressed file and attest to completeness. One import accepts up to 12 files, 384 KiB of UTF-8 text, and 1,000 data rows. FinOpsDeck has no independent access to the BigQuery job or its access policy.
- Preview shows the scope, source rows, and original-currency totals. It requires the documented billing account type marker for a direct account, exact UTC billing month, a currency, a supported charge category, and a native export timestamp at or before capture. An empty result supplies no evidence of zero spend. Resold accounts require a separate scope contract. [Billing account types and schema](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/focus-export)
- Confirm within 15 minutes. Each batch has an ID, a paged row view, and original NDJSON downloads. A complete identical capture does not create a duplicate, even if its rows are reordered. A newer capture replaces the active snapshot for that account and month. Undo removes that batch's originals and report while retaining its capture identity, and restores the previous accepted snapshot when one exists.

## Costs and verification

Each original currency has separate totals for `BilledCost`, `EffectiveCost`, `ContractedCost`, and `ListCost`. Input amounts follow BigQuery's `NUMERIC` range and scale. Totals retain their exact values even when they exceed the range of a single row. An explicit zero contributes zero. If a row has a null amount, the corresponding total is unavailable for that currency. Either charge period endpoint can be absent. Credits already reflected by Google in a cost axis are kept in that axis, and the original download retains the nested credit and other provider fields. [Google cost and credit mappings](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/focus-export) · [BigQuery decimal types](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/data-types#decimal_types)

The archive is independent of the Google Cloud Standard export, issued invoices, and collected costs. Reconciliation with a Google Cloud invoice and the provider's available reporting scope remains **Experimental**. The workflow reads uploaded files through the administrator session and adds no Google API calls, BigQuery jobs, Cloud Storage writes, or scheduled jobs. A confirmed batch fits its source data and report within one bounded D1 row. Original downloads use attachment semantics with the NDJSON media type. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)

A local Node 26 benchmark of 30 warm parser runs on 971 synthetic rows and 393,145 bytes measured about 11.1 ms at the 95th percentile. This measures parser elapsed time only. Hosted CPU at the upper limit remains unverified against the Free Worker's 10 ms per-invocation allowance. [Workers CPU limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)

## Compare saved billing months

Open an active FOCUS capture and choose the month comparison in the saved batch. The comparison uses the active captures for that billing account and the immediately preceding UTC billing month. Each capture must have been taken on or after its billing month ended. The two capture times describe the saved BigQuery results. Google can append adjustments later, and the native export omits invoice IDs. [Google billing period and conformance details](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/focus-export)

Each currency keeps its own `BilledCost`, `EffectiveCost`, `ContractedCost`, and `ListCost` values. A missing currency withholds its comparison. An unavailable cost axis leaves the other axes visible. An explicit zero contributes as a reported value. Where the billed amounts can be reconciled to both saved sets of rows, the changes are broken down independently by charge category, service, resource, and source project. The charge categories distinguish corrections, and project labels show the source identifiers. Unattributed amounts and the total beyond the displayed groups remain visible.

The optional comparison reads projections from at most two archived captures in one D1 statement. It adds no BigQuery queries, Google API requests, scheduled jobs, or archive writes. Reconciliation with an authorized Google account and a live invoice remains open, so this capability is Experimental.
