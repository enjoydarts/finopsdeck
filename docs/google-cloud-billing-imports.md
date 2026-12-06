# Google Cloud BigQuery standard billing imports

Open **Costs → Invoice imports → Google Cloud Billing** to archive a complete result for one Cloud Billing account and invoice month. The importer reads newline-delimited JSON from a BigQuery **Standard usage cost** export. It preserves the original files and reports amounts before credits, signed credits, and net costs in each original currency. [Standard billing schema](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage)

## Download a complete result

1. In the Google Cloud console, open **BigQuery** and find the `gcp_billing_export_v1_…` table in the dataset configured for **Standard usage cost** in Cloud Billing. Use access that covers the full billing account. The operator needs `bigquery.jobs.create` on the query project and `bigquery.tables.getData` on the source table. A restricted view or row-level policy can exclude projects. [Set up billing exports](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery) · [Query permissions](https://docs.cloud.google.com/bigquery/docs/running-queries#required_permissions)
2. Open a SQL query and choose a recent UTC timestamp within the table's BigQuery time travel window. Pin the table to that timestamp with `FOR SYSTEM_TIME AS OF`. Replace the example account, invoice month, and timestamp below. Keep the two predicates so the result covers every visible project, service, charge type, correction, and credit assigned to the invoice month at that snapshot. BigQuery query and storage costs depend on your project. Review the estimated bytes and use your usual cost limits. [BigQuery time travel](https://docs.cloud.google.com/bigquery/docs/access-historical-data) · [Query cost controls](https://docs.cloud.google.com/bigquery/docs/best-practices-costs)

   ```sql
   SELECT t.*
   FROM `PROJECT.DATASET.gcp_billing_export_v1_123456_ABCDEF_123456` AS t
     FOR SYSTEM_TIME AS OF TIMESTAMP '2026-11-05 09:00:00+00'
   WHERE t.billing_account_id = '123456-ABCDEF-123456'
     AND t.invoice.month = '202610';
   ```

3. Wait for the successful query and record its complete row count with the `FOR SYSTEM_TIME AS OF` timestamp. Enter that snapshot time in FinOpsDeck, for example `2026-11-05T09:00:00Z`. The table timestamp determines which revision is current even if overlapping queries complete out of order. Query results report `totalRows` for the full result set. [Snapshot semantics](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/query-syntax#for_system_time_as_of) · [Complete result count](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/getQueryResults)
4. With the same query results selected, choose **Save results** and download **newline-delimited JSON**. For a Cloud Storage destination choose **JSON (Newline Delimited)**, compression **None**, and a fresh path. Wait for the extract job to succeed and download every file it created. Keep the files from the same result set and save them as `.json`, `.jsonl`, or `.ndjson`. [Local query results](https://docs.cloud.google.com/bigquery/docs/writing-results#save-query-results) · [Cloud Storage export](https://docs.cloud.google.com/bigquery/docs/exporting-data#export_query_results)

If your download omits empty `credits` arrays or uses a different timestamp representation, replace `SELECT t.*` with `SELECT TO_JSON_STRING(t) AS line` and keep the same `FOR SYSTEM_TIME AS OF` timestamp. Download the successful query result as newline-delimited JSON and unpack each `line` string into its own line in a UTF-8 `.ndjson` file. Decoding only the outer record preserves every decimal inside the original row. The BigQuery JSON function encodes array values as JSON arrays and timestamps as UTC ISO 8601 strings. [BigQuery SQL to JSON encoding](https://docs.cloud.google.com/bigquery/docs/reference/standard-sql/json_functions#json_encodings)

```python
import json
from pathlib import Path

records = Path('query-results.json').read_text(encoding='utf-8-sig').split('\n')
lines = [json.loads(record)['line'] for record in records if record.strip()]
with Path('billing.ndjson').open('x', encoding='utf-8', newline='\n') as output:
    output.writelines(line + '\n' for line in lines)
```

## Preview, confirm, and undo

- Enter the billing account ID, invoice month, result row count, and table snapshot time such as `2026-11-05T09:00:00Z`. Select all uncompressed files, attest to the complete result, and select **Preview**. One import accepts up to 12 files, 384 KiB, and 1,000 data rows. An empty export does not establish a zero-cost month. For results exceeding these limits, retain the complete set for offline reconciliation.
- Review the account, invoice month, original-currency totals, and row errors. FinOpsDeck checks that all rows match the declared scope, row count, and capture boundary. It rejects the resource dimension from Google's separate Detailed export. The administrator attests to which table was queried and supplies the completion evidence. FinOpsDeck has no direct connection to the query job. [Detailed export schema](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/detailed-usage)
- Confirm within 15 minutes. The confirmed batch has an ID, a paged row view, and downloads of the original files. An identical result at the same capture leaves the existing batch in place. A newer capture for the same account and invoice month replaces the active snapshot. Each saved revision has separate totals.
- Undo removes the saved originals and report while retaining the batch ID. Undoing the active revision reveals the preceding confirmed snapshot if one exists. Billing exports can contain sensitive project names and labels. Downloads and imports require the FinOpsDeck administrator session.

## Compare two invoice months

Open the active batch for a billing account and use the invoice-month comparison. FinOpsDeck compares it with the active batch for the immediately previous invoice month. It shows both capture dates and keeps each currency separate. If the prior month or a currency is missing, the comparison leaves that amount unavailable. Explicit zero amounts participate in the comparison.

FinOpsDeck shows changes only when both active snapshots were captured at or after midnight on the first day of their respective following months in US Pacific time. If either capture is earlier, the comparison identifies which month needs a new export. Refresh that month with a complete result from a new BigQuery snapshot taken after the cutoff. The cutoff is a FinOpsDeck eligibility rule. An issued invoice requires separate evidence, and late usage or corrections can change the export after the cutoff. [Cloud Billing Reports time range](https://docs.cloud.google.com/billing/docs/how-to/reports#time-range) · [Standard export invoice and correction semantics](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage#differences-between-exported-data-and-invoices)

Review the change in costs before credits, signed credits, and net costs. The cost-type breakdown reconciles regular cost, tax, adjustments and rounding against the saved net difference. Google assigns a billing line to its invoice month, which can follow the month when the usage occurred. The comparison reads the two Standard exports and uses their saved totals and validated monetary rows. It makes no requests to BigQuery. [Google Cloud invoice-month examples](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage#query-examples)

### Review cost change drivers

Open **Cost change drivers** inside the invoice-month comparison to see the contributions by service, SKU, and project. The detail uses the same two active Standard snapshots for the same Cloud Billing account and adjacent invoice months. Each dimension shows the exact signed changes in costs before credits, credits, and net costs in the original currency. Each dimension independently reconciles to the same invoice-month change.

Services match by `service.id`, SKUs by the pair `service.id` and `sku.id`, and projects by `project.id`. Descriptions are display labels. A rename keeps the same group, and two IDs can have the same description. A residual accounts for costs with missing IDs and groups beyond the display limit. [Standard billing schema](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage) · [Google Cloud service and SKU identifiers](https://docs.cloud.google.com/billing/v1/how-tos/catalog-api)

The ordinary invoice-month comparison keeps its single bounded D1 read. Opening the driver detail asks D1 for a compact set of identifiers, display labels, and row positions from the original Standard files, including past imports. FinOpsDeck matches these by file part and row to the exact monetary amounts validated during import and saved in the same confirmed snapshots. Driver detail requires complete, matching rows in the selected account and invoice-month scope. It adds no schema migration, Google API requests, or recurring work. Google Cloud account reconciliation remains **Experimental** pending a comparison with authorized live invoice evidence.

## Amounts and verification

Each net amount adds `cost` and every signed `credits[].amount` on that row. An explicit empty credit list contributes zero. Tax, regular cost, adjustments, and rounding are visible at row level. FinOpsDeck preserves the uploaded decimal values, with no intermediate binary rounding in the sum. Google's invoice comparison example converts each amount to integer micros before summing, so totals can differ at that precision. Charge timestamps can precede the invoice month when late usage or corrections appear. [Google invoice and correction semantics](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage#differences-between-exported-data-and-invoices) · [Invoice query examples](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage#query-examples)

Amounts belong to the selected export. The workflow keeps its archive separate from issued invoice totals, provider collections, and FOCUS data. Google Cloud account reconciliation remains **Experimental** and requires an authorized invoice-month comparison. Automated collection, the Cost table CSV, and Detailed usage cost exports remain separate candidates. The native Google export has its own [FOCUS usage cost import](google-cloud-focus-imports.md). Uploading a downloaded file requires no Google credentials in FinOpsDeck, queries, Cloud Storage writes, or recurring jobs.

Preview parses the files and issues an encrypted confirmation token without storing a draft. Each confirmed D1 batch stores no more than 1,800,000 UTF-8 bytes of source and normalized data. A local Node run took approximately 13–16 ms of elapsed parser time on a warm 1,000-row, 393,000-byte sample. Hosted CPU differs from this local measurement. Free Workers allow 10 ms of CPU per request, and uploads near the maximum have not been proven within this limit. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [Workers CPU limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)
