# Contracts and renewals

Open **Costs → Contracts and renewals** to track manually recorded monthly and yearly fees. Save the original amount and currency, start date, first scheduled renewal, and tax treatment. You can also save the contract URL, specify an end date, assign a project, and select the connection that reports its bills.

## Payment schedule and monthly equivalent

The monthly equivalent expresses the recurring quote on a monthly basis. A yearly contract contributes its full known payable amount to its scheduled renewal month. Calendar dates use UTC intervals. The start date is inclusive and the end date is exclusive. Short months use their last day while retaining the original renewal day for later months.

Taxes included in the quote are counted once. Add a known tax amount to a tax-exclusive quote. Unknown tax leaves the payable amount unresolved and the original quote visible. The monthly equivalents, scheduled payments and billed fees retain their original currencies.

From **Cloudflare account billing**, select **Registrar registrations** to check a domain's expiry and auto-renew state. Open the manual annual contract form from an active domain to prefill its connection and name. Use the expected renewal date, amount and currency from your billing evidence. [Cloudflare Registrar review](audits/cloudflare.md#registrar-registration-and-renewal-review)

## Review fixed costs in a filtered Overview

With **Monthly comparison and forecast** visible, select a billing connection or a project in **Overview**. Use the **Billing** category or leave the category set to **All**. Leave the date filters clear or select the entire current UTC calendar month. A partial or historical date range shows a message about the supported period.

Selecting both a connection and a project requires a contract to match both. A project selection on its own includes manual contracts assigned directly to it. The original-currency filter applies to the payment schedule and matched fees.

The schedule shows scheduled payments, matched billed fees, the portion from recorded Cloudflare invoice lines, and the count of unresolved renewals for each original currency. A known zero is shown as zero. Conflicting payer or currency evidence on an active contract requires review. Archived fee matches use the saved payer and original currency. Open a dated renewal to review its contract evidence.

This section is available for connections without a supported usage forecast. The payment schedule and variable usage forecast appear separately. Where the existing model supports a combined estimate, it requires matching connection, original currency, and UTC month with resolved fee evidence.

## Match an invoice

Open a contract, select its renewal date, and choose the billed ledger item that represents that fee. The connection, currency, exact gross amount and applicable date must agree. Shared billing evidence can match one renewal across connections. Lookalike records with an unresolved payer block a second match. A material change between selection and submission requires a fresh selection. A later correction or removed source prompts a reconciliation review.

Set an end date after the last matched renewal and create a successor to change previously matched pricing or schedules. Archiving stops future scheduling and preserves matches. Removing a match keeps its history.

The costs forecast can combine variable usage with scheduled and matched fees in the same connection and currency. The summary counts a matched fee once. Unresolved fees withhold the combined amount. The standalone contract report includes manual contracts and shows original-currency subtotals. The records describe scheduled payments and matched bills. The application uses the provider ledger to establish billed amounts. [Data contract](decisions/0004-provider-data-contracts.md) · [REST and MCP](api.md#rest)

For AI/ML API, the eligible usage forecast covers posted model debits in USD for a verified wallet. Contracts enter its combined estimate when they are assigned to that connection and due in the same UTC month. The model debit itself is excluded from the eligible charges for matching a fixed fee. [AI/ML API month-end forecast](audits/aimlapi.md#month-end-model-usage-forecast)

### Record a Cloudflare fixed fee from an invoice

1. In Cloudflare, open **Manage Account → Billing → Invoices and documents** for the account configured in the FinOpsDeck connection. Download the issued invoice and find the flat-rate recurring fee under charges for the upcoming period. Record the invoice number and the fee's position among the charge lines. Number the charge lines from 1 in document order across pages and skip headings, subtotals and totals. [Cloudflare invoice download](https://developers.cloudflare.com/billing/manage/invoices/) · [Cloudflare invoice layout](https://developers.cloudflare.com/billing/understand/how-billing-works/)
2. In **Contracts and renewals**, open the Cloudflare contract and select the renewal on the first date covered by the invoice line. Enter the invoice number, line position, invoice issue date, first and last covered dates, original currency and exact gross fee for that line. Confirm that the line is the recurring fee for the selected Cloudflare account. Use the displayed currency and amount. If tax is only shown for the whole invoice and the gross amount for this line is unclear, leave the fee unresolved until the amount is supported.
3. Record the line. The registered payable, including a known applicable tax, must match exactly. A charge line can match only one renewal for the same Cloudflare account, including across multiple connections. Remove an existing match before correcting the line. Changing the connection generation, including when a connection is paused, puts the recorded match under review. The evidence remains in the contract history.

The contract views and eligible monthly forecasts identify the portion of billed fixed costs recorded from invoices. A matched fee moves from scheduled to billed and is counted once in the combined metered and fixed fee forecast for that renewal month. The entered line documents the billed amount. The invoice entry does not establish payment and leaves renewal reminders eligible. Outstanding balances can be reviewed in Cloudflare account billing. FinOpsDeck stores the selected evidence and requests no Cloudflare API calls for this workflow. The provider observation ledger keeps its original source and scope. [Cloudflare Billable Usage coverage](https://developers.cloudflare.com/billing/manage/billable-usage/)

## Renewal reminders

Enable reminders on the contracts page and configure Slack or Discord under **Alerts → Notification channels**. The scheduler considers today through the next seven UTC calendar days. It queues one reminder per renewal for the destinations enabled at that point. A valid invoice match, an obsolete renewal date or disabling reminders cancels affected pending deliveries. The notice uses the current quoted amount, renewal date and a link to the contract page. [Notification delivery](operations.md)
