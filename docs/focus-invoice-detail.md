# FOCUS 1.4 Invoice Detail CSV

Open **Costs → Invoice imports → FOCUS Invoice Detail** to validate and archive a complete replacement delivery for one invoice issuer, billing account and exact billing period. Use a UTF-8 CSV with at most 128 KiB, 250 detail lines and 64 columns, including extensions. A leading UTF-8 byte-order mark and LF or CRLF line endings are accepted. This workflow uses the Overwrite/Replacement model. [Invoice Detail](https://focus.finops.org/docs/specification/v1-4/datasets/invoice-detail/) · [Correction handling](https://focus.finops.org/docs/specification/v1-4/attributes/correction-handling/)

## Prepare, preview and confirm

1. Obtain the issuer's complete replacement file and its delivery timestamp. Enter that timestamp in UTC, then confirm that the file contains the complete scope. Use a new delivery timestamp for a new revision. A timestamp in the future or one at or before the active delivery is rejected.
2. Preview the file. Review the original-currency totals and the Open, Issued and Voided statuses. Errors identify the source line and column when available.
3. Confirm within 15 minutes. The same confirmation can be replayed for the saved batch. If another operation changes the scope before confirmation, generate a new preview. A duplicate of the active delivery is detected even when row order, header order, line endings or decimal spelling change. A genuinely later delivery advances the history even when its content matches an earlier version.
4. Open a batch in history to inspect the rows or download the original. A newer delivery replaces the active revision for that scope. Undo removes the selected batch's file and detail. Undoing the active revision restores the latest remaining version, if present. History keeps the batch metadata and timestamps.

## Validation and amounts

The validator checks the 18 mandatory columns, file-local conditions for the four conditional columns, exact period boundaries, invoice identifiers and statuses, and in-file payment references. When billing and payment currencies match, it also compares exact amounts at the reported settlement grain. It preserves `x_` extension columns. FOCUS date/time columns use UTC with whole seconds. For the two standard monetary columns, the preview uses exact decimal arithmetic. Source tokens can have up to 128 characters with an absolute exponent of up to 100. [FOCUS numeric format](https://focus.finops.org/docs/specification/v1-4/attributes/numeric-format/) · [FOCUS date/time format](https://focus.finops.org/docs/specification/v1-4/attributes/datetime-format/) · [Payment currency billed cost](https://focus.finops.org/docs/specification/v1-4/columns/invoice-detail/payment-currency-billed-cost/)

Issued `BilledCost` is totaled by `BillingCurrency`. Open and Voided lines retain their statuses. Payment currency and amount remain visible per detail line. Exact numeric totals from the published single-scope scenarios were USD 1,578.63 and USD 3.33. The second scenario retained AUD settlement amounts separately. The published multi-period scenario was rejected as a single upload because it spans more than one scope. [Official Invoice Detail examples](https://focus.finops.org/docs/specification/v1-4/sections/appendix/invoice-detail/)

The archive retains the original bytes, including the issuer's decimal spelling and extensions. CSV download is available after the spreadsheet safety check. When a field could be interpreted as a formula, the original remains available as a `.txt` attachment for inspection in a text editor.

## Scope of verification

The workflow validates evidence available inside the file. Complete delivery, issuer-specific capabilities and monetary fields, invoice balances, external reference invoices and reconciliation to Cost and Usage depend on outside evidence. This archive has independent totals. Adding its amounts to provider reports or forecast inputs requires verified billing-account identity and reconciliation.

The supported workflow covers single-scope replacement CSVs. Other FOCUS datasets, multi-scope deliveries, additive and ledger corrections, provider-specific exports, and creating new FOCUS datasets from stored observations remain separate work. [Delivery handling](https://focus.finops.org/docs/specification/v1-4/attributes/delivery-handling/)

Preview reads the scope and uses a short-lived authenticated encrypted payload. Confirmation and undo each use a guarded database write. This workflow adds no scheduled work or provider API requests.
