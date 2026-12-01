# Domain registrar account billing

| Service | Scope and reported data | Connection |
| --- | --- | --- |
| Dynadot | Current account funds for every currency listed by the official JSON balance command. | Enable the API for the production account and copy its key. [Dynadot account balance](https://www.dynadot.com/domain/api-commands) |
| NameSilo | Current account funds. The API omits currency, so the connection uses the currency confirmed in NameSilo. | Generate a production key in Account → API Manager. Enter the original funds currency. [Account balance](https://www.namesilo.com/api-reference/pages?uid=account/get-account-balance) · [API parameters](https://www.namesilo.com/api-reference) |
| Gandi | Organization prepaid amount and warning threshold in the original currency. Confirm the invoice currency to see rolling purchases and uninvoiced term orders. The optional domain read lists the entire portfolio visible to the token. | Create an organization personal access token under Sharing with **View organization** and **View billing admin**. The token is bound to one organization. [Gandi audit](../audits/gandi.md) |
| DNSimple | Original invoice amounts, wallet payments and refund status. UTC daily summaries describe the issue-date cohort. DNS Analytics supplies query counts by account and zone, and inventory counts reflect the visible domains and zones. | Create an account token with Billing Read, plus optional Domains and Zones Read. Enter the account ID and the currency shown on its invoices. [DNSimple audit](../audits/dnsimple.md) |

DNSimple reconciles every page within the requested range before displaying the issue-date cohort. The collector preserves the original document amount and separate wallet payment even when a document was refunded. Refund postings and charge service periods require additional data. The Billing Charges endpoint is in Public Preview. [Billing charges](https://developer.dnsimple.com/v2/billing-charges/)

Dynadot and NameSilo require a key in their HTTPS query string. FinOpsDeck sends it to the fixed balance route with redirects disabled. Personal and domain details in API responses are ignored. Verified against vendor contracts and synthetic fixtures on November 30, 2026.
