# FOCUS 1.3 Cost and Usage CSV

Open **Costs → Invoice imports → FOCUS 1.3 Cost and Usage** to preview and archive a complete Cost and Usage snapshot. Workspace owners and administrators can preview, confirm, undo and download imports. Workspace viewers can see import history, available saved totals and the scope of validation.

## Prepare a snapshot

Use one UTF-8 CSV with at least one detail row and a consistent `InvoiceIssuerName`, `BillingAccountId`, `BillingPeriodStart`, and `BillingPeriodEnd` across the whole file. Include every detail row for that issuer, billing account and exact billing period. Each line keeps its own charge period, which can differ from the billing period. The file's date and time fields use UTC with whole seconds. FinOpsDeck accepts a leading UTF-8 byte-order mark, LF or CRLF line endings, quoted fields, and `x_` extension columns. This workflow handles whole-scope replacement deliveries. Append, delta and ledger deliveries require a separate workflow. [FOCUS 1.3 Cost and Usage](https://focus.finops.org/docs/specification/v1-3/datasets/cost-and-usage/) · [FOCUS date and time format](https://focus.finops.org/docs/specification/v1-3/attributes/datetime-format/)

The current file limits are 128 KiB of UTF-8 data, 250 detail rows, and 80 columns including extensions. These limits bound each upload, preview, and download. Preview can return up to 50 row validation issues, with the file line, column and rule identifier where available. File and report limits also apply to uploads with long source values or large validation reports. A partial file from the same billing period cannot serve as a complete replacement. [Validation evidence and parser measurements](focus-cost-usage-validation.md)

## Preview and confirm

1. Select the CSV and enter the provider's **Delivery time (UTC)**, for example `2026-12-06T08:30:00Z`. You can include three fractional digits before `Z`. Use the provider's delivery timestamp and confirm that the file contains the complete scope. Future timestamps are rejected.
2. Optionally open **Provider capabilities** and choose **Yes** or **No** for criteria the provider's documentation or delivery metadata establishes. Leave other criteria **Unknown**. For example, declaring measured usage requires both `ConsumedQuantity` and `ConsumedUnit`. The archive records the declarations and the rules revision used to validate the file.
3. Choose **Preview file**. Correct any reported issues and preview again. Review the issuer, billing account, period, row count, each original-currency total and the validation scope. Preview leaves the archive unchanged.
4. Choose **Confirm snapshot** within 15 minutes. Use the same signed-in account and site origin. If another confirmation or an undo changed the scope after preview, check **Import history** and preview the intended file again.

## Read the totals

The preview and saved summary show `BilledCost`, `EffectiveCost`, `ListCost`, and `ContractedCost` independently for each original `BillingCurrency`. They remain four measures of the same source data. Read each measure separately and keep currencies separate. Each axis sums the exact signed amounts in the file, including explicit zero values and repeated detail rows. Missing required monetary values cause validation to fail. A subtotal describes the archived lines in that currency and requires invoice evidence for reconciliation. [FOCUS cost and usage columns](https://focus.finops.org/docs/specification/v1-3/datasets/cost-and-usage/#columns-in-this-dataset)

## Replace, undo and download

- A genuinely later delivery becomes **Current** for its exact scope, even if it repeats the contents of an earlier delivery. Older versions remain in **Import history**. The same delivery time with equivalent rows is already archived, even if header order, row order, line endings or equivalent decimal spelling differ. Different data at the same delivery time produces a conflict. Replaying a successful confirmation does not create a second batch.
- An owner or administrator can choose **Undo import** for a saved version. Undo removes that version's file, totals and validation report and retains its history entry. Undoing the current version makes the most recent remaining version current, if one exists. An undone delivery cannot be revived by submitting it again. A new replacement needs a provider delivery time later than every saved or undone delivery for the same scope.
- In the **Current** batch, choose **Download CSV** to get the verified original bytes. If a value might be interpreted as a spreadsheet formula, the batch offers **Download original as text** instead. Open the text attachment in a text editor. Either attachment preserves source rows, extensions, line endings and number spelling as uploaded. If another version becomes current or the source cannot be reverified, open the current batch from history and check its status again.

## Evidence and coverage

The archive checks the published FOCUS 1.3 rules that can be evaluated in its supported profile. The provider's identity, delivery completeness, actual capabilities, and agreement with invoices require separate evidence. The totals stay in this archive, independently of provider collection, financial reports and forecasts. FOCUS 1.4 Invoice Detail and provider-native billing files use their own import paths. The workflow runs on demand and adds no provider requests or scheduled work. The validation record describes tested rules, unresolved checks, independent Validator findings and the limits of the available performance measurements. [Validation record](focus-cost-usage-validation.md)
