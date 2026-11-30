# Infrastructure accounts

Each connection covers the account identified by its credential. The collector uses HTTPS and GET requests. The tests use documented response shapes and synthetic account data. Authenticated live verification is pending.

## Vultr

Create a dedicated user with **Manage Billing**, open **Account → Other → API**, and enable their Personal Access Token. Apply Vultr's API source-IP restrictions when the collector has a stable egress address. This permission also lets the user change billing settings, so keep other user privileges disabled. [Billing permissions](https://docs.vultr.com/support/platform/users/what-permissions-can-be-granted-to-users) · [API setup](https://docs.vultr.com/platform/other/api/enable-user-api-access)

- `GET https://api.vultr.com/v2/account` reports the signed USD balance and pending charges. Pending charges are an estimate.
- `GET /v2/billing/history?per_page=100` reads the first page of the billing ledger and records invoice amounts in USD by invoice ID and issue date. Payments, credits, and other transaction types are excluded. The list carries no complete-history guarantee or service period. [Payment history](https://docs.vultr.com/platform/billing/view-payment-history) · [Ledger schema](https://github.com/vultr/govultr/blob/master/billing.go) · [Currency](https://docs.vultr.com/support/platform/billing/does-vultr-support-local-currency-invoicing)
- `GET /v2/account/bandwidth` reports inbound and outbound transfer and the instance, free, and purchased bandwidth allowances for the current Cloud Compute billing cycle. Quantities retain the provider's GB unit and the measured transfer window. [Bandwidth usage](https://docs.vultr.com/platform/billing/view-bandwidth-usage) · [Bandwidth schema and timestamp format](https://github.com/vultr/govultr/blob/master/account_test.go)

## Akamai Linode

Use **Cloud Manager → My Profile → API Tokens** to create a personal access token with **Account Read Only** (`account:read_only`). The attached user needs `view_account` and `list_billing_invoices` when identity and access roles apply. Use one connection per billing account. [Token setup](https://techdocs.akamai.com/cloud-computing/docs/manage-personal-access-tokens)

- `GET https://api.linode.com/v4/account` reports the signed USD balance and the current invoice estimate. Transfer charges are excluded from the estimate. [Account schema](https://techdocs.akamai.com/linode-api/reference/get-account)
- `GET /v4/account/invoices?page=1&page_size=100` uses the first returned page. Each row preserves the invoice ID and USD subtotal, tax, and total, with the issue date in UTC. A single invoice is recorded independently of the rest of the listing. [Invoice schema](https://techdocs.akamai.com/linode-api/reference/get-invoices) · [Timestamp convention](https://techdocs.akamai.com/linode-api/reference/time-values)

## UpCloud

In the UpCloud Control Panel, open **Account → API tokens**, choose **Add new API token**, and keep token creation privileges disabled. Choose a dedicated subaccount with permission to read billing details where available. The token inherits the user's permissions. [Token setup](https://upcloud.com/docs/guides/managing-api-tokens/) · [Account roles](https://developers.upcloud.com/1.3/3-accounts/)

- `GET https://api.upcloud.com/1.3/account/billing/summary/{YYYY-MM}` returns the reported month total using its native currency. The collector reads the current and previous UTC calendar months during sync. Historical import requests an exact complete month. The current-month value is estimated and completed periods report UpCloud usage costs. The response supplies a usage summary with no invoice status or tax breakdown. [Billing summary](https://developers.upcloud.com/api/1.3/account#get-monthly-billing-summary-with-resource-details)
- `GET /1.3/account/current_network_usage` reports the current Network Transfer Pool bytes sent, allowance accrued and projected monthly allowance with the upstream update time. [Network usage](https://developers.upcloud.com/api/1.3/account#get-current-network-usage)

## Leaseweb

As a Master or Admin user, open **Customer Portal → Administration → API Key**, create an API key, and edit its allowed request types to leave **GET** selected. The collector transmits the key in `X-LSW-Auth`. [Key setup and permissions](https://kb.leaseweb.com/kb/customer-portal-api/customer-portal-api-api-key-management/)

`GET https://api.leaseweb.com/invoices/v1/invoices` requests the complete previous UTC calendar month by invoice creation date during sync. Historical import requests the selected complete calendar month. Totals, net amounts, and tax are summed per native currency across `PAID`, `OPEN`, and `OVERDUE` invoices. Months without issued invoices supply no monetary observation. The collector verifies that the first 100 requested rows cover the complete result. It rejects a truncated month to avoid reporting an understated total. [Invoices API](https://developer.leaseweb.com/docs/#tag/invoices)

## Civo

Copy the key for the account under **Civo Dashboard → Profile → Security**. Civo's account key can also administer infrastructure. Organizations may have several keys, each tied to a single account. [Key setup](https://www.civo.com/docs/account/api-keys)

`GET https://api.civo.com/v2/quota` reports usage and limits for instances, CPU cores, memory, disk capacity, volumes, snapshots, and public IPs across the account. Memory and disk retain the vendor's MB and GB units. Explicit zeroes are accepted and missing measures are omitted. [Quota schema](https://www.civo.com/api/quota) · [Account-wide scope](https://www.civo.com/docs/account/quota)

## Hostinger

Generate an expiring token under **hPanel → API**. The bearer token inherits the user's privileges, which can include placing paid orders. [API setup](https://www.hostinger.com/support/10840865-what-is-hostinger-api/) · [Authentication reference](https://docs.hostinger.com/api-reference/overview)

`GET https://developers.hostinger.com/api/billing/v1/subscriptions` lists subscriptions for the account. The active count uses the API's `active` status. Each auto-renewed subscription with a future `next_billing_at` and a reported `renewal_price` contributes its next estimated amount, converted from cents in the reported currency. Subscription renewal estimates are separate from billed cost. [OpenAPI specification](https://developers.hostinger.com/openapi/openapi.json)
