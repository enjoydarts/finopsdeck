# Communications account reports

Use the scope and credential shown in each connection guide. These adapters read directly from the provider APIs. Monetary balance, native messaging credits, and usage counts appear as separate measures.

| Service | Account scope and data | Authentication and setup |
| --- | --- | --- |
| Telnyx | The account's reported balance, available credit and credit limit in the API currency. These are current readings. | In the Mission Control Portal, open API Keys and create a key under the billing account. The key can perform other API operations. [Balance API](https://github.com/team-telnyx/telnyx-toolkit#-balance--payments) |
| Bird | The Connectivity account's prepaid monetary balance or native credits. Postpaid accounts have no prepaid balance reading. | In the MessageBird Connectivity Dashboard, open Developers, then API access (REST). Create and copy a Live access key. [Balance API](https://developers.messagebird.com/api/balance/) · [Key setup](https://developers.messagebird.com/tutorials/getting-started-101/) |
| Plivo | Cash credits in USD from the main account. FinOpsDeck checks the returned account ID. | Copy Auth ID and Auth Token from the Plivo Console dashboard for the main account. The same credentials can manage the account. [Account API](https://docs.plivo.com/docs/account/api/account) |
| BulkSMS | Account credits, the daily outbound SMS part quota, and daily sent and received message, part, and native credit totals for complete API-visible reports. | Open Settings → Developers → API Tokens. Create a token and copy its ID and secret. [API audit](../audits/bulksms.md) |
| Mailtrap | Token-visible account inventory and sending statistics. Subscription cycle counters and limits and Marketing statistics are collected when a token identifies a single visible account. | Open Settings → API Tokens. Select the intended account and grant read access to the reports you need. [API audit](../audits/mailtrap.md) |

Mailtrap retains native day labels and the documented rate denominators. A reported zero remains a measurement. BulkSMS uses explicit UTC message filters and requires a complete scan. Contact addresses, phone numbers and message content are excluded from stored metrics.

Documentation checked November 30, 2026. Collection is tested with synthetic responses shaped like the published contracts.
