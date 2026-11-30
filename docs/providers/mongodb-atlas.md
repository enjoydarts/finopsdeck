# MongoDB Atlas billing

Connect the organization that Atlas bills. In Atlas, select that organization and copy its ID from Organization Settings. Under **Identity & Access → Applications**, choose **Add new Service Account**, set a name and secret expiration, and select **Organization Billing Viewer** under Organization Permissions. Choose **Create** and copy the client ID and the one-time client secret into FinOpsDeck. If your organization enforces an API access list, add the collector’s outbound IP address or CIDR to the service account. [Atlas service account setup](https://www.mongodb.com/docs/atlas/configure-api-access/?interface=atlas-ui&programmatic-access=service-account)

FinOpsDeck exchanges those credentials for a bearer token once per collection. The token stays in memory for that collection. All requests use `https://cloud.mongodb.com`. Authentication uses `POST /api/oauth/token` and invoice reads use the Atlas Administration API v2. [Service account token API](https://www.mongodb.com/docs/atlas/api/service-accounts/generate-oauth2-token/)

| What FinOpsDeck shows | Atlas source and period |
| --- | --- |
| Current accrued charges | The pending invoice’s `amountBilledCents` for the current billing cycle. Atlas can revise the amount until it closes the invoice. |
| Issued invoice charges | `amountBilledCents` on finalized invoices for the previous UTC calendar month. The organization total is a provider-reported cost. Atlas provides billed cost in billing currency through its separate FOCUS report. |
| Invoice credits | The separate `creditsCents` field from each pending or issued invoice, with its original sign. |
| Project and cluster charges | The sum of invoice line items’ `totalPriceCents`, grouped by project ID and, where available, by project ID plus cluster name. |

Atlas denominates these fields in US cents. FinOpsDeck converts them to USD using integer arithmetic. The organization totals use the amounts Atlas reports directly. Project and cluster figures are overlapping views of line items. Organization-level items, credits, discounts and tax can cause those figures to differ from the invoice total. FinOpsDeck excludes payments, balances, refunds, notes, contact information and nested linked invoices. Paying and linked organizations can represent overlapping charges. [Pending invoice schema](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-listorginvoicepending) · [Issued invoice schema](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/2025-03-12/operation/operation-getorginvoice)

History imports each completed UTC month on its last calendar day. Each amount retains the invoice period. When several invoices fall in one month, their amounts are summed over the span they cover. When an open invoice omits its end date, the pending observation ends at collection time and the normalized billing-period end stays unknown. Missing invoices produce an empty period. [List invoices and period filters](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-listorginvoices)

Each collection reads up to three pages of 20 issued invoice summaries and up to five invoice details within an eight-request budget. An incomplete summary list produces a collection error. When detail reads fail or exceed that limit, FinOpsDeck keeps the organization totals and reports a partial collection. Each response is limited to 256 KiB. [Native FOCUS field definitions](https://www.mongodb.com/docs/atlas/billing/focus-report/) · [Atlas provider audit](../audits/mongodb-atlas.md)
