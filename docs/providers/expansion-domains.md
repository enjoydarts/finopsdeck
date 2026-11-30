# Domain registrar account billing

| Service | Scope and reported data | Connection |
| --- | --- | --- |
| Dynadot | Current account funds for every currency listed by the official JSON balance command. | Enable the API for the production account and copy its key. [Dynadot account balance](https://www.dynadot.com/domain/api-commands) |
| NameSilo | Current account funds. The API omits currency, so the connection uses the currency confirmed in NameSilo. | Generate a production key in Account → API Manager. Enter the original funds currency. [Account balance](https://www.namesilo.com/api-reference/pages?uid=account/get-account-balance) · [API parameters](https://www.namesilo.com/api-reference) |
| Gandi | Organization prepaid amount and warning threshold in the returned currency. The optional invoice currency also enables trailing 12-month purchases and outstanding orders. | Select the organization and create a personal access token from Sharing with access to its billing information. [Organization billing](https://api.gandi.net/docs/billing/) |
| DNSimple | Issued charge totals, collected totals, outstanding amounts, refunded charge count, and product type allocations for a UTC issue date. Domain and zone counts are current account readings. | Use an account access token and enter the account ID and original invoice currency. The Billing Charges route is in public preview. [Billing charges](https://developer.dnsimple.com/v2/billing-charges/) · [Domains API](https://developer.dnsimple.com/v2/domains/) · [Zones API](https://developer.dnsimple.com/v2/zones/) |

DNSimple reads one issue date at a time and discards the entire monetary report if pagination shows the response was incomplete. The issued amount preserves the provider's reported face values, including subsequently refunded charges. Collected and outstanding amounts are separate readings. The charge list lacks a net cash or credit-adjustment ledger. Only DNSimple exposes dated history among the reads above.

Dynadot and NameSilo require a key in their HTTPS query string. FinOpsDeck sends it to the fixed balance route with redirects disabled. Personal and domain details in API responses are ignored. Verified against vendor contracts and synthetic fixtures on November 30, 2026.
