# Application and compute platforms

Each connection monitors a vendor billing account, organization, or wallet. The collectors use published HTTPS read endpoints. The tests use documented response shapes and synthetic accounts. Authenticated live verification is pending.

## Heroku

Create a personal CLI authorization for the Heroku account that owns the invoices. Start with `heroku authorizations:create --description FinOpsDeck --scope identity` and use an authorization that can read account invoices. Enter the three-letter currency code shown on the Heroku statement. The invoice API omits currency, and the connector uses the currency you enter for every returned invoice. [OAuth scope and authorization setup](https://devcenter.heroku.com/articles/oauth#direct-authorization)

`GET https://api.heroku.com/account/invoices` with the version 3 Accept header reads the first page of personal account invoices. The response gives the combined total, charges, and credits. Each observation retains the provider's invoice ID and original inclusive calendar dates. The connector stores those dates as a UTC interval with an exclusive end. Heroku classifies the invoice API as development. [Invoice schema](https://devcenter.heroku.com/articles/platform-api-reference#invoice-list)

## Northflank

Create a team or organisation API token with **Organisation → Admin → Billing → Read**. An organisation or independently billed team can read the complete billing customer. For a team billed by an organisation, the collector shows the team's usage and spending under its own ID. Customer credits require customer-level access. [Token setup](https://northflank.com/docs/v1/application/secure/grant-api-access) · [Billing scope](https://northflank.com/docs/v1/api/billing-api)

The daily report records native usage quantities and reported spend for one complete UTC day. PaaS, BYOC and network charge breakdowns are displayed separately from the daily total. Historical import requests one such day at a time. The credit report records current spendable and pending totals, available and pending grants, and the signed balance adjustment. The invoice report follows up to four pages of 50 documents and displays each customer invoice total separately. If further pages remain, that read is marked unavailable and the other complete reports can still be shown. The daily usage and invoice lists select the current billing schema and retain the response currency. [Experimental capability audit, scope and limits](../audits/northflank.md)

## MatMul Cloud

In the MatMul Cloud console, open **CLI & API** and create an account owner key. The billing API requires the owner role, which also grants control of deployments and billing. `GET https://api.matmul.cloud/v1/billing/` converts the reported USD cents into monetary values for prepaid balance, spending and purchased credits over the preceding 24 hours, and the daily spending limit. The instance limit is a count. The rolling figures use the provider's reported window without assigning a calendar date. [Billing and authentication schema](https://matmul.cloud/docs/api#billing)

## Aircloud

Create an API key with billing access in the Aircloud organization and provide the billing account UUID. Aircloud documents a narrower Finance role for billing reporting. Finance permissions can also manage billing methods and spend limits. [API key roles](https://docs.aircloud.dev/account/api-keys) · [Billing permissions](https://docs.aircloud.dev/account/billing)

- `GET https://plane.aircloud.dev/v1/billing/balance?account_id=…` verifies the returned account and records the spendable balance, posted ledger balance, and unsettled metered usage in the reported currency. Aircloud has already deducted unsettled usage from the spendable balance.
- `GET /v1/billing/accounts/{accountId}/usage?from_=…&to=…` reports the complete requested UTC day. Cost and billable seconds use the vendor's returned totals. The collector checks both summary boundaries and preserves fractional seconds.

[Aircloud response schemas](https://docs.aircloud.dev/account/billing)

## GetBlock

Generate a Platform API key in the GetBlock dashboard. This is the credential for the Platform API, which also manages resources such as RPC endpoints. `GET https://public-api.getblock.io/api/v1/balance` keeps the prepaid USD balance and remaining Compute Units apart. The plan and top-up Compute Units are also displayed independently. [Platform API](https://docs.getblock.dev/platform-api/) · [Balance schema](https://docs.getblock.dev/platform-api/api-reference/get-balance/)

## Hanzo

Create a secret API key in the Hanzo platform for the wallet you want to monitor. The key can also send metered requests. `GET https://api.hanzo.ai/v1/billing/balance` reads the payer wallet selected by the credential. Depending on the account, that wallet belongs to an organization or an individual. The available amount, ledger balance, cash, promotional credit, remaining postpaid credit line, and amount due retain their distinct meanings. The API reports rounded USD cents, which the collector converts to decimal USD. [API keys](https://docs.hanzo.ai/docs/api-keys/) · [Balance schema](https://docs.hanzo.ai/docs/openapi/billing/get-billing-balance/)
