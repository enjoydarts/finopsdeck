# Azure Cost Management exports

Open **Costs → Invoice imports → Azure Cost Management** to archive a completed export run and read its FOCUS cost and usage data. The importer accepts native `FocusCost` files with dataset version **1.0r2** and manifest version **2024-04-01**. Supported export scopes include a subscription, a billing account, and a billing profile. [Azure FOCUS schema](https://learn.microsoft.com/en-us/azure/cost-management-billing/dataset-schema/cost-usage-details-focus) · [Azure export types](https://learn.microsoft.com/en-us/rest/api/cost-management/exports/get?view=rest-cost-management-2025-03-01#exporttype)

## Get the files from Azure

1. In the Azure portal, open **Cost Management**, select the billing scope, and open **Exports**. Open an existing suitable export or select **Create**. The Azure operator needs permission to work with exports at that scope and to read the delivered files.
2. On **Datasets**, choose **Cost and usage details (FOCUS)**, set the dataset version to **1.0r2**, and select your reporting period. On **Destination**, choose **CSV** and compression **None**. Azure creates the manifest and CSV partitions in your selected storage location.
3. Wait for a completed export in **Run history**. Open the destination in **Azure Storage Explorer** and download `manifest.json` and every CSV partition from that one run. Keep the original filenames and bytes. Upload these files to FinOpsDeck together. [Create exports and download data](https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/tutorial-improved-exports)

Azure export availability depends on the billing agreement and chosen scope. Azure storage and export delivery can incur charges. Uploading already downloaded files uses only the FinOpsDeck administrator session. [Azure export prerequisites and limitations](https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/tutorial-improved-exports)

## Preview, confirm and undo

- Select the manifest and all CSV partitions, declare that they cover the reported range, and open the preview. Limits are 16 KiB for the manifest, 384 KiB of CSV data, twelve partitions, 1,000 data rows, 128 columns, and 64 billing-period and currency groups. FinOpsDeck verifies partition names, bytes, and data row counts. For an oversized run, use Azure's supported export scope and date controls to obtain a smaller complete export.
- Compare the original-currency totals, reporting scope, and range before confirming. The preview identifies problematic files and rows. Its encrypted confirmation expires after 15 minutes. The saved batch has an ID that can be used to find it in history.
- An identical upload for a run already saved leaves its archive in place. Within the same Azure scope and exact manifest range, revisions are ordered by the run's submission timestamp. Earlier confirmed versions remain visible in history. Undoing the current batch removes its stored source files and data and makes the preceding accepted version current when one exists.
- Open a saved batch to page through its rows or download the original manifest and files. CSV files with formula-like text are delivered through the text download. Their underlying bytes are preserved.

## Amounts and coverage

The Costs view shows `BilledCost`, `EffectiveCost`, `ContractedCost`, and `ListCost` separately for each billing period and billing currency. Signed corrections and explicit zeros retain their decimal values. Identical charge lines within a delivered export each contribute once per occurrence. The manifest range describes the export run. Each cost row identifies its billing and charge periods separately.

The archive is separate from provider collection, issued invoice totals, residual balances, and allowances. Export ranges can overlap. Each tabulated total covers the selected run. Azure billing reconciliation and an authorized account export remain unverified. This path validates the supported file contract and preserves the delivered records. FOCUS conformance for the complete dataset requires additional verification. [Azure cost and usage schema](https://learn.microsoft.com/en-us/azure/cost-management-billing/dataset-schema/cost-usage-details-focus)

Preview uses a bounded in-memory upload and an encrypted confirmation token. Confirmation, history, downloads, and undo use D1. FinOpsDeck bounds the stored report and originals to 1,800,000 UTF-8 bytes per batch, with metadata stored alongside them. This workflow uses neither scheduled Azure queries nor background jobs. [D1 deployment limits](https://developers.cloudflare.com/d1/platform/limits/)

Batch detail returns up to 50 selected charge rows, the batch totals, and its file list from D1. In a local 151-row synthetic archive, opening the one-row final page reduced the database response from 233,850 to 1,167 bytes. The four original-currency cost axes and file downloads retain their saved contents. [Archive checks](../apps/web/test/azure-focus-imports.test.ts)

## Compare saved export months

Open an active batch and choose the monthly comparison. The two saved runs must cover adjacent complete UTC calendar months, use the same Azure export resource and recognized granularity, and have been submitted after their respective month ended. The comparison uses the latest active run for each range. The month boundaries come from the export manifests. Each line keeps its original charge and billing periods. [Azure export run history](https://learn.microsoft.com/en-us/rest/api/cost-management/exports/get-execution-history?view=rest-cost-management-2025-03-01) · [Azure FOCUS schema](https://learn.microsoft.com/en-us/azure/cost-management-billing/dataset-schema/cost-usage-details-focus#version-10)

For each billing account and original currency, the screen compares `BilledCost`, `EffectiveCost`, `ContractedCost`, and `ListCost` independently. A partition missing from one month appears as unavailable. Explicit zeros, credits, corrections, and repeated rows retain their source amounts. Billed-cost changes reconcile independently by charge type, service, and resource. Each breakdown shows up to 12 drivers along with any unattributed amounts and the sum of the remaining drivers. Case variants of recognized subscription ARM resource IDs share a driver. Other resource identifiers use their saved spelling. [Azure Resource Graph identifier casing](https://learn.microsoft.com/en-us/azure/governance/resource-graph/concepts/explore-resources)

The comparison reads at most two archived runs and supports up to 64 billing account and currency combinations. Opening it makes no Azure requests and adds no background activity. The amounts describe the two export runs. An authorized comparison with a live Azure account or issued invoice remains open. [Comparison tests](../apps/web/test/azure-focus-imports.test.ts)

## Download a consolidated cost and usage CSV

Workspace owners and administrators can open **Azure FOCUS 1.0r2 Cost and Usage CSV** from Azure imports or an active batch. Select one to three active archived runs for distinct, complete UTC calendar months. They must come from the same Azure export resource, use the same recognized granularity, and contain rows for one consistent billing account. The picker links to the original manifest and partitions for each run.

Use runs submitted at or after 00:00 UTC on the sixth day of the month following each covered month. For example, a run covering all of April qualifies from May 6 at 00:00 UTC. FinOpsDeck uses this cutoff because Azure can refresh prior-month exports during the first five days. The cutoff applies to the consolidated download. The saved-month comparison uses its own eligibility rule. [Azure export schedule](https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/tutorial-improved-exports#export-schedule)

FinOpsDeck checks that the selected runs are still active, matches the records verified at import, and verifies the hash of the original manifest and CSV partitions. It requires the supported Azure FOCUS columns and matching column sets across all partitions. The download uses one header in the first chronological run's column order. Partitions with matching headers are appended directly. When the column order differs, FinOpsDeck checks the partition and reorders its cells, preserving the original CSV field representations. Azure extension columns, currencies, and repeated lines are kept. Rows follow their archive month, manifest partition order, and original line order.

Select only runs with spreadsheet-safe values. The archive offers the original files, including text downloads for unsafe CSV files. If a revision supersedes a selected run, reopen the picker and select its active replacement.

The download is limited to 3,000 data rows and 1,179,648 UTF-8 bytes. It is generated on demand from D1 without Azure requests, writes, jobs, or a stored copy of the consolidated CSV. It represents Azure-native 1.0r2 cost and usage evidence. Use the issued invoice for invoice totals. Full FOCUS conformance and live Azure reconciliation remain unverified. [Azure FOCUS 1.0 schema](https://learn.microsoft.com/en-us/azure/cost-management-billing/dataset-schema/cost-usage-details-focus#version-10)
