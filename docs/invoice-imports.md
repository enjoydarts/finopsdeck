# Invoice imports

Open **Costs → Invoice imports** to import issued invoice totals from a FinOpsDeck invoice template. Imported invoices are listed and totaled separately in their original currencies. Provider costs, forecasts, and contract reconciliation use the existing datasets until account identity and overlap with these invoices can be verified.

Use the same screen to archive a native invoice-detail file, an Azure cost export, or a Google Cloud BigQuery standard billing result. [FOCUS Invoice Detail](focus-invoice-detail.md) · [Azure Cost Management exports](azure-focus-imports.md) · [Google Cloud Billing imports](google-cloud-billing-imports.md)

## Prepare a file

Download a CSV header or an empty JSON array from the import screen. Use UTF-8 with at most 64 KiB and 100 invoices per file. CSV accepts quoting and doubled quotation marks, with line endings of LF or CRLF. The CSV header and every JSON object use the following eight required fields. Column order can vary.

| Field | Value |
| --- | --- |
| `issuer` | The legal name of the party that issued the invoice. Use the same name across files for the same issuer. |
| `billingAccountId` | The issuer's billing account identifier. Case is significant. |
| `invoiceId` | The issuer's invoice or credit document identifier. Case is significant. |
| `currency` | The uppercase ISO 4217 billing currency. |
| `billingPeriodStart` | Inclusive date in `YYYY-MM-DD`. |
| `billingPeriodEnd` | Exclusive date after `billingPeriodStart`, in `YYYY-MM-DD`. |
| `issuedOn` | The issue date in `YYYY-MM-DD`, as stated on the document. |
| `billedAmount` | The exact signed total in the billing currency, including taxes and credits already reflected on the document. In JSON use a string. Use a decimal point, with digits on both sides when there is a fractional part. |

Use one row per issued invoice or credit document. Enter a zero amount when the source explicitly reports zero. Preserve the signed amount on a credit document and record each credit only once. Payment status and settlement dates are outside this template.

```json
[
  {
    "issuer": "Example Hosting",
    "billingAccountId": "acct-example",
    "invoiceId": "invoice-example-2026-11",
    "currency": "USD",
    "billingPeriodStart": "2026-11-01",
    "billingPeriodEnd": "2026-12-01",
    "issuedOn": "2026-12-01",
    "billedAmount": "19.9500"
  }
]
```

## Preview, confirm, and undo

1. Select the format and file, then open the preview. Validation errors include the affected CSV record's first line number or the JSON array's one-based row number where available. Correct the file and preview it again.
2. Review the rows and original-currency totals. Confirm the preview within 15 minutes. Confirmation stores the complete batch under one ID. A duplicate issuer, billing account and invoice ID rejects the entire batch, including duplicates added by another import after the preview. Issuer matching uses normalized uppercase text, with `ß` and `ẞ` both matching `SS`. The saved name retains its input case. Repeating the same confirmation returns the same batch.
3. Open a batch from history to inspect the documents or download CSV or JSON. CSV exports label the issuer column `issuerEscapedV1`. The importer recognizes that header and reverses the spreadsheet safety escaping for issuer, account and invoice identifiers. Keep the header and apostrophes when reusing a download. JSON preserves the saved text and numeric strings directly. When converting formats, split files that exceed the upload byte limit.
4. Undo a batch to remove all its imported rows. The history keeps the batch ID, original row count, creation time and undo time. Preview the corrected file to import it under a new ID.

The raw upload is processed in memory. The preview uses a short-lived authenticated encrypted payload and writes no draft to D1. Confirmation and undo each use one transactional D1 batch. The workflow uses the authenticated admin session and same-origin form protection.

The FinOpsDeck template records invoice-level summary totals. For an issuer's native FOCUS 1.4 Invoice Detail CSV, use the separate import and export workflow with its own column validation and revision history. [FOCUS Invoice Detail CSV guide](focus-invoice-detail.md)
