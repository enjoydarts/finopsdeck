# Communications account reports

Use the scope and credential shown in each connection guide. These adapters read directly from the provider APIs. Monetary balance, native messaging credits, and usage counts appear as separate measures.

| Service | Account scope and data | Authentication and setup |
| --- | --- | --- |
| Telnyx | The account's reported balance, available credit and credit limit in the API currency. These are current readings. | In the Mission Control Portal, open API Keys and create a key under the billing account. The key can perform other API operations. [Balance API](https://github.com/team-telnyx/telnyx-toolkit#-balance--payments) |
| Bird | The Connectivity account's prepaid monetary balance or native credits. Postpaid accounts have no prepaid balance reading. | In the MessageBird Connectivity Dashboard, open Developers, then API access (REST). Create and copy a Live access key. [Balance API](https://developers.messagebird.com/api/balance/) · [Key setup](https://developers.messagebird.com/tutorials/getting-started-101/) |
| Plivo | Cash credits in USD from the main account. FinOpsDeck checks the returned account ID. | Copy Auth ID and Auth Token from the Plivo Console dashboard for the main account. The same credentials can manage the account. [Account API](https://docs.plivo.com/docs/account/api/account) |
| BulkSMS | Account credits, available credit limit field, the daily message limit and the number of messages remaining today. The provider does not supply historical profile readings. | Open Settings, then Developers and API Tokens. Create a token and copy its ID and secret. [OpenAPI specification](https://www.bulksms.com/developer/json/v1/openapi.yaml) |
| Mailtrap | Whole-account counts and rates for delivery, bounce, open, click and spam. Scheduled collection reads the previous reporting date and historical collection reads the selected date. | Under Settings and API Tokens, add an Email Sending token with access to the account. Copy the ID from the account URL. [Sending Stats API](https://mailtrap.io/blog/email-sending-stats-api-launch/) |

The current balance APIs provide no historical invoice list. Mailtrap returns day labels and rates without a reporting timezone field. Rates retain their original meaning and display as percentages. A successful reported zero is kept. The adapters do not retain telephone numbers, addresses, emails or contact data from the responses.

Documentation checked November 30, 2026. Collection is tested with synthetic responses shaped like the published contracts.
