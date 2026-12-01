# Application and compute platforms

Each connection monitors a vendor billing account, organization, or wallet. The collectors use published HTTPS read endpoints. The tests use documented response shapes and synthetic accounts. Authenticated live verification is pending.

## Heroku

Sign in to the personal account that owns the invoices and create a direct authorization with `heroku authorizations:create --description FinOpsDeck --scope global`. This scope grants read and write access across the account. FinOpsDeck uses the token for two GET routes on `api.heroku.com`. Heroku bills personal accounts in USD. Connections saved with an earlier currency selection use USD for new observations. [Authorization scopes](https://devcenter.heroku.com/articles/oauth#scopes) · [Invoice currency](https://help.heroku.com/KANEH8I1/where-can-i-find-my-invoices)

The invoice list reports each document’s total, charges and credits for its billing period. The credit list reports each grant’s original amount and remaining balance in cents, which FinOpsDeck converts to USD. Each list follows up to four pages independently. Team billing and Enterprise license usage have separate APIs. [Heroku audit and coverage](../audits/heroku.md)

## Northflank

Create a team or organisation API token with **Organisation → Admin → Billing → Read**. An organisation or independently billed team can read the complete billing customer. For a team billed by an organisation, the collector shows the team's usage and spending under its own ID. Customer credits require customer-level access. [Token setup](https://northflank.com/docs/v1/application/secure/grant-api-access) · [Billing scope](https://northflank.com/docs/v1/api/billing-api)

The daily report records native usage quantities and reported spend for one complete UTC day. PaaS, BYOC and network charge breakdowns are displayed separately from the daily total. Historical import requests one such day at a time. The credit report records current spendable and pending totals, available and pending grants, and the signed balance adjustment. The invoice report follows up to four pages of 50 documents and displays each customer invoice total separately. If further pages remain, that read is marked unavailable and the other complete reports can still be shown. The daily usage and invoice lists select the current billing schema and retain the response currency. [Experimental capability audit, scope and limits](../audits/northflank.md)

## MatMul Cloud

In the MatMul Cloud console, open **CLI & API** and create an organization owner key. The role also grants deployment and billing access. The connector reads the prepaid balance, rolling figures, limits, ledger entries, instance estimates and live offers. Daily posted usage requires a complete ledger scan for the UTC posting date. Rolling figures, funding movements and estimates have independent metrics. [MatMul Cloud audit](../audits/matmul-cloud.md) · [Billing and authentication schema](https://matmul.cloud/docs/api#billing)

## Aircloud

Connect an organization-scoped API key and its billing account UUID. The connector reads account balances, complete UTC-day metered costs and quantities, invoice components, ledger transactions, monthly forecasts, project/model inference usage and current realtime token prices. Historical project/model chargeback is verified against the same account. The reported-cost ledger uses the daily account total. [Aircloud audit](../audits/aircloud.md) · [Billing guide](https://docs.aircloud.dev/account/billing)

## GetBlock

Generate a Platform API key in the GetBlock dashboard. This is the credential for the Platform API, which also manages resources such as RPC endpoints. `GET https://public-api.getblock.io/api/v1/balance` keeps the prepaid USD balance and remaining Compute Units apart. The plan and top-up Compute Units are also displayed independently. [Platform API](https://docs.getblock.dev/platform-api/) · [Balance schema](https://docs.getblock.dev/platform-api/api-reference/get-balance/)

## Hanzo

Create a secret API key in the Hanzo platform for the wallet you want to monitor. The key can also send metered requests. `GET https://api.hanzo.ai/v1/billing/balance` reads the payer wallet selected by the credential. Depending on the account, that wallet belongs to an organization or an individual. The available amount, ledger balance, cash, promotional credit, remaining postpaid credit line, and amount due retain their distinct meanings. The API reports rounded USD cents, which the collector converts to decimal USD. [API keys](https://docs.hanzo.ai/docs/api-keys/) · [Balance schema](https://docs.hanzo.ai/docs/openapi/billing/get-billing-balance/)
