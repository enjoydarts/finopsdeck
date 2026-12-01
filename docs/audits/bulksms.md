# BulkSMS

## Verification

Experimental as of 2026-12-01. The audit covers BulkSMS JSON API 1.1.0 and synthetic responses. No authorized real account was available. One connection represents the BulkSMS account that owns its API token. [API reference](https://www.bulksms.com/developer/json/v1/) · [Published OpenAPI schema](https://www.bulksms.com/developer/json/v1/openapi.yaml)

| Capability | Status | Scope and evidence |
| --- | --- | --- |
| Authentication | Experimental | A dedicated account token ID and token secret authenticate both fixed report routes using HTTP Basic over TLS. The credential also supports sending messages. |
| Credit balance and limit | Experimental | The profile reports the current native credit balance and an optional integer credit limit. Existing metric IDs and account scope are preserved. |
| Daily sending quota | Experimental | The profile supplies the current allowance and remaining allowance. A concatenated outgoing SMS consumes one unit per message part. Reset time and provider time zone remain unknown. |
| Daily usage and history | Experimental | An exhaustive filtered message list yields counts of sent and received messages, message parts and native credits for each direction. The reporting day follows the time BulkSMS processed each submission or receipt. |
| Monetary cost and FOCUS | Planned | The public API supplies native credits. A dated monetary debit, amount and transaction currency would be needed for reported cost. |
| Invoices, payments, purchased credit bundles and plans | Planned | The public JSON API has no read endpoint for these records. The provider directs customers to their online credit history or support for transactions. |
| Organization inventory and browser authorization | Planned | The schema exposes an individual account profile and token authentication. It does not publish a cross-account inventory, OAuth authorization flow or read-only grant. |

[Profile, message and authentication schemas](https://www.bulksms.com/developer/json/v1/openapi.yaml) · [Quota and prepaid credits](https://www.bulksms.com/support/frequently-asked-questions.htm) · [Terms and transaction records](https://www.bulksms.com/company/terms-and-conditions.htm)

## Credentials and reads

Create a dedicated token under **Settings → Developers → API Tokens**. Store its ID in `keyId` and secret in `apiKey`. BulkSMS documents token authentication as the standard method and requires it for accounts created after 2026-04-29. FinOpsDeck sends the token only to `api.bulksms.com` on the following two exact GET routes. The public API also has a message-send **GET** operation under a different path, so a restriction to HTTP GET alone would be insufficient. [Token creation guide](https://www.bulksms.com/resources/insights/generating-your-api-token-and-secret.htm) · [API operations](https://www.bulksms.com/developer/json/v1/openapi.yaml)

| Route | Data retained | Maximum reads |
| --- | --- | --- |
| `/v1/profile` | Numeric balance, optional credit limit, daily part allowance and remaining parts. The receipt supplies the snapshot timestamp. | One per snapshot |
| `/v1/messages` | Daily account totals for outgoing and incoming messages, parts and native credits. All use the selected UTC day. | Five per snapshot or historical day, 100 rows per request |

The profile can contain account contact details, sender addresses, tax data and payment references. The message list has no field projection and may contain message text, sender and recipient addresses, submission IDs and customer references. The adapter discards these fields during collection. Only a validated numeric message ID survives between page reads in memory. FinOpsDeck stores account totals and normalized source status. [Response properties](https://www.bulksms.com/developer/json/v1/openapi.yaml)

## Day coverage, pagination and credits

Both directions appear when the direction filter is omitted. FinOpsDeck always supplies two `submission.date` clauses with explicit UTC offsets, inclusive at the lower midnight and exclusive at the next midnight. Native timestamps are normalized and checked against that interval. The API describes this as processing time for outgoing submissions and incoming receipts. Scheduled messages become retrievable after their delivery date, and an actual delivery time is a different event. Historical results describe rows visible when queried and may change on recollection. [Message retrieval and submission date](https://www.bulksms.com/developer/json/v1/openapi.yaml)

FinOpsDeck requests descending records and adds `id<lastId` for every continuation. BulkSMS explicitly permits short pages even when more records exist. Only a valid empty array proves completion, including when the first response is empty. Up to 400 messages can fit in four full pages followed by that empty read. Missing fields, the page cap, malformed envelopes, records outside the selected date, duplicate or increasing IDs and failed requests cannot create a false daily total. A missing or malformed optional quantity suppresses that direction’s part or credit total. Verified message counts and independently valid quantities remain available. A malformed quantity also marks its source unavailable. Within the documented default window, a complete query with no visible messages in that direction yields zero for the corresponding counts, parts and credits. No rate is multiplied by a message count. [Filters, ordering, page limit and message schema](https://www.bulksms.com/developer/json/v1/openapi.yaml)

The provider documents a rolling seven-day default for message listing. FinOpsDeck explicitly requests a closed UTC day even for yesterday. The schema permits earlier dates and does not give a maximum retention period. When an older query returns messages, FinOpsDeck reports only the observed directions and marks their totals as having unknown completeness. A native zero on an actual message remains zero. An empty response or an absent direction on an older date creates no measurements. BulkSMS distinguishes web delivery-report availability and warehouse retention from production reads. Its web FAQ gives 30 days for those delivery reports. Its data processing addendum describes removal of message data from production to controlled warehouse storage. Neither document guarantees that an older result contains all records that originally existed. [API message listing](https://www.bulksms.com/developer/json/v1/openapi.yaml) · [Delivery-report availability](https://www.bulksms.com/support/frequently-asked-questions.htm) · [Data processing addendum](https://www.bulksms.com/company/data-processing-addendum.htm)

Credit balance, credit limit and each message’s `creditCost` retain their native credit unit. Purchases, refunds, expiry and transfers can also affect the balance. The SMS quota counts parts independently of their credit cost. The API specifies no currency or per-account purchased rate for the message records. Billing currency, remaining credit value in money and reported monetary cost therefore remain unknown. [Account and message schema](https://www.bulksms.com/developer/json/v1/openapi.yaml) · [Credit and quota FAQ](https://www.bulksms.com/support/frequently-asked-questions.htm)

BulkSMS documents authorization failures (401/403), invalid parameters (400), and temporary unavailability (429/503), without a numerical read-rate guarantee. A failed or oversized daily scan publishes no partial totals. A successful independent profile remains visible. Rate-limited responses retain retry timing when supplied. [BulkSMS error reference](https://www.bulksms.com/developer/json/v1/errors/)
