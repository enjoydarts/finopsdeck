# Contracts and renewals

Open **Costs → Contracts and renewals** to track manually recorded monthly and yearly fees. Save the original amount and currency, start date, first scheduled renewal, and tax treatment. You can also save the contract URL, specify an end date, assign a project, and select the connection that reports its bills.

## Payment schedule and monthly equivalent

The monthly equivalent expresses the recurring quote on a monthly basis. A yearly contract contributes its full known payable amount to its scheduled renewal month. Calendar dates use UTC intervals. The start date is inclusive and the end date is exclusive. Short months use their last day while retaining the original renewal day for later months.

Taxes included in the quote are counted once. Add a known tax amount to a tax-exclusive quote. Unknown tax leaves the payable amount unresolved and the original quote visible. The monthly equivalents, scheduled payments and billed fees retain their original currencies.

From **Cloudflare account billing**, select **Registrar registrations** to check a domain's expiry and auto-renew state. Open the manual annual contract form from an active domain to prefill its connection and name. Use the expected renewal date, amount and currency from your billing evidence. [Cloudflare Registrar review](audits/cloudflare.md#registrar-registration-and-renewal-review)

## Match an invoice

Open a contract, select its renewal date, and choose the billed ledger item that represents that fee. The connection, currency, exact gross amount and applicable date must agree. Shared billing evidence can match one renewal across connections. Lookalike records with an unresolved payer block a second match. A material change between selection and submission requires a fresh selection. A later correction or removed source prompts a reconciliation review.

Set an end date after the last matched renewal and create a successor to change previously matched pricing or schedules. Archiving stops future scheduling and preserves matches. Removing a match keeps its history.

The costs forecast can combine variable usage with scheduled and matched fees in the same connection and currency. The summary counts a matched fee once. Unresolved fees withhold the combined amount. The standalone contract report includes manual contracts and shows original-currency subtotals. The records describe scheduled payments and matched bills. The application uses the provider ledger to establish billed amounts. [Data contract](decisions/0004-provider-data-contracts.md) · [REST and MCP](api.md#rest)

For AI/ML API, the eligible usage forecast covers posted model debits in USD for a verified wallet. Contracts enter its combined estimate when they are assigned to that connection and due in the same UTC month. The model debit itself is excluded from the eligible charges for matching a fixed fee. [AI/ML API month-end forecast](audits/aimlapi.md#month-end-model-usage-forecast)

## Renewal reminders

Enable reminders on the contracts page and configure Slack or Discord under **Alerts → Notification channels**. The scheduler considers today through the next seven UTC calendar days. It queues one reminder per renewal for the destinations enabled at that point. A valid invoice match, an obsolete renewal date or disabling reminders cancels affected pending deliveries. The notice uses the current quoted amount, renewal date and a link to the contract page. [Notification delivery](operations.md)
