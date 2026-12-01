# PDF.co provider audit

Reviewed 2026-12-01. Experimental. Verification uses synthetic responses. Staging had zero authorized PDF.co accounts at review.

| Capability | Status | Evidence and coverage |
| --- | --- | --- |
| Balance | Experimental | Current remaining document-processing credits for the account authenticated by the API key. |
| Usage and history | Planned | The balance response contains a single integer. The public API index lists no dated account usage, credit transaction or balance history report. |
| Quota and subscription | Planned | Plan allowances, billing cycle, purchased packs, refill settings and credit expiry are absent from the account response. |
| Cost and invoices | Planned | PDF.co directs customers to a separate billing portal to download invoices. The reviewed API supplies no monetary ledger, currency or invoice amount. |
| Other accounts and resources | Planned | The source reports one balance for the supplied key. It returns no stable account ID, linked-account inventory or resource breakdown. |

## Connection and fixed read

Use the API key from the dashboard of the PDF.co account to monitor. Separate PDF.co accounts can have different balances. The vendor documents a broadly usable API key for integrations, including its local MCP server. The published integration guides provide no delegated browser grant or balance-only key scope. The connector sends the key in the `x-api-key` header on one GET to `https://api.pdf.co/v1/account/credit/balance` per snapshot. The endpoint accepts no query parameters and has no pagination or date selection. [Balance endpoint](https://developer.pdf.co/api/account-balance-info) · [Authentication for integrations](https://support.pdf.co/en/articles/11315941-error-401-unauthorized) · [MCP setup](https://developer.pdf.co/api/mcp/overview) · [Account selection](https://support.pdf.co/en/articles/11315994-error-402-not-enough-credits)

The documented success object contains only `remainingCredits`, a JSON integer. The connector records the exact nonnegative balance as `pdfco.remaining_credits`, in credits, for resource `account` at the response receipt time. A returned zero is a valid balance. Errors, partial responses, duplicate keys, extra fields, missing data and malformed quantities leave the source unavailable and preserve the last successful observation. Document-processing responses can also carry this field alongside document URLs and job IDs. The balance reader accepts only its endpoint’s response shape and never requests documents, templates or jobs. [Balance schema and example](https://developer.pdf.co/api/account-balance-info) · [Document API response example](https://support.pdf.co/en/articles/11996326-how-to-download-output-files-from-api-requests)

PDF.co documents HTTP 402 when an operation requires more credits than are available, including accounts with positive balances. That error supplies no numeric balance. It documents per-key request limits in fixed one-minute windows, with different limits for trial, paid and custom accounts. HTTP 429 follows the collector’s retry policy. A rejected balance request cannot establish a rate limit, plan or remaining balance as a dashboard metric. [Response codes](https://developer.pdf.co/api/response-codes) · [Insufficient credits](https://support.pdf.co/en/articles/11315994-error-402-not-enough-credits) · [Rate limits](https://support.pdf.co/en/articles/11141293-i-m-getting-a-rate-limit-error-429-too-many-requests)

## Financial interpretation

Subscription grants, credit packs, automatic refills and processing can change the balance. The scalar does not separate these movements, identify a plan, give a reset date or measure account-wide consumption over a period. FinOpsDeck retains its own observations from connection time and offers no PDF.co historical backfill. Published costs per page or operation are credit estimates and depend on the workflow. The connector emits no currency amount or FOCUS cost record. [How balances are reported](https://support.pdf.co/en/articles/11141307-how-to-check-remaining-credits) · [Credit packs and refills](https://support.pdf.co/en/articles/11374456-why-can-t-i-buy-a-credit-pack) · [Usage estimates](https://support.pdf.co/en/articles/11141295-how-many-credits-do-i-need)

Customers can use the billing portal for their actual invoices. The public API index and setup guides reviewed did not document a supported third-party account invoice export, organization activity report or finance OAuth scope. The existing API key field and credit metric retain their original identifiers. [Billing and invoices](https://support.pdf.co/en/articles/11274640-how-to-manage-your-billing-info-and-invoices) · [Public documentation index](https://developer.pdf.co/llms.txt)
