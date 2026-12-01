# Domain registrar account billing

| Service | Scope and reported data | Connection |
| --- | --- | --- |
| Dynadot | Native multi-currency balances, current domain inventory, price tier, and daily order amounts and status. Order figures describe submitted orders. | Unlock the account in Tools → API and copy the production key. [Dynadot audit](../audits/dynadot.md) |
| NameSilo | USD account funds, account-wide domain and portfolio counts, upcoming expirations and historical orders. Supply the currency confirmed for order amounts if needed. | Create a production key in Account → API Manager. [NameSilo audit](../audits/namesilo.md) |
| Gandi | Organization prepaid amount and warning threshold in the original currency. Confirm the invoice currency to see rolling purchases and uninvoiced term orders. The optional domain read lists the entire portfolio visible to the token. | Create an organization personal access token under Sharing with **View organization** and **View billing admin**. The token is bound to one organization. [Gandi audit](../audits/gandi.md) |
| DNSimple | Original invoice amounts, wallet payments and refund status. UTC daily summaries describe the issue-date cohort. DNS Analytics supplies query counts by account and zone, and inventory counts reflect the visible domains and zones. | Create an account token with Billing Read, plus optional Domains and Zones Read. Enter the account ID and the currency shown on its invoices. [DNSimple audit](../audits/dnsimple.md) |

DNSimple reconciles every page within the requested range before displaying the issue-date cohort. The collector preserves the original document amount and separate wallet payment even when a document was refunded. Refund postings and charge service periods require additional data. The Billing Charges endpoint is in Public Preview. [Billing charges](https://developer.dnsimple.com/v2/billing-charges/)

Dynadot and NameSilo use exact allowlisted HTTPS reads with query-string authentication and redirects disabled. NameSilo uses the automation endpoint. Registrar order amounts and payment or credit activity remain separate from invoice charges.
