# Infrastructure accounts

Each connection covers the account identified by its credential. The collector uses HTTPS and GET requests. The tests use documented response shapes and synthetic account data. Authenticated live verification is pending.

## Vultr

Enable a Personal Access Token for a dedicated user with **Manage Billing** under **Account → Other → API**. Check that the user's API allowlist includes the collector's source IP or subnet. Manage Billing also permits invoice payments and changes to billing settings. Use the credential for the account or parent billing account you intend to monitor. [Billing permissions](https://docs.vultr.com/support/platform/billing/how-do-i-add-an-authorized-billing-user) · [API setup](https://docs.vultr.com/platform/other/api/enable-user-api-access) · [IP allowlist](https://docs.vultr.com/support/platform/users/how-can-i-manage-api-access-for-users)

- `GET https://api.vultr.com/v2/account` returns the signed USD balance and estimated pending charges. [Account schema](https://github.com/vultr/govultr/blob/master/account_test.go)
- `GET /v2/billing/history?per_page=100` follows up to seven ledger pages and retains issued invoice amounts in USD by invoice ID and UTC issue date. An incomplete ledger supplies no invoice amounts in that sync. The ledger provides invoice documents without service periods, with no dated backfill or provider retention guarantee. [Payment history](https://docs.vultr.com/platform/billing/view-payment-history) · [Ledger schema](https://github.com/vultr/govultr/blob/master/billing.go) · [Currency](https://docs.vultr.com/support/platform/billing/does-vultr-support-local-currency-invoicing)
- `GET /v2/account/bandwidth` returns Cloud Compute transfer and the instance, free, and purchased allowances for the current measured period in native GB. A valid previous cycle is saved to history during the same sync. Vultr counts outbound transfer to the internet toward the cap. [Bandwidth usage](https://docs.vultr.com/platform/billing/view-bandwidth-usage) · [Bandwidth schema and timestamp format](https://github.com/vultr/govultr/blob/master/account_test.go) · [Usage calculation](https://docs.vultr.com/support/platform/billing/how-is-bandwidth-usage-calculated)

## Akamai Linode

Use **Cloud Manager → My Profile → API Tokens** to create a personal access token with **Account Read Only** (`account:read_only`). The attached user needs `view_account` and `list_billing_invoices`. Transfer usage is optional and also requires `view_network_usage`. Use one connection per billing account. [Token setup](https://techdocs.akamai.com/cloud-computing/docs/manage-personal-access-tokens) · [Identity and Access roles](https://techdocs.akamai.com/cloud-computing/docs/identity-access-cm-available-roles)

- `GET https://api.linode.com/v4/account` reports the signed USD balance and the current invoice estimate. Transfer charges are excluded from the estimate. [Account schema](https://techdocs.akamai.com/linode-api/reference/get-account)
- `GET /v4/account/invoices?page=1&page_size=100` reads up to five complete pages. Each document keeps its invoice ID, UTC issue date, and reported USD subtotal, tax, and total. Calendar-month spend requires a billing period, which the invoice list omits. [Invoice schema](https://techdocs.akamai.com/linode-api/reference/get-invoices) · [Timestamp convention](https://techdocs.akamai.com/linode-api/reference/time-values)
- `GET /v4/account/transfer` reports current-month use, allowance, and billable transfer in the API's GB for the global pool and separately for each regional pool. A transfer permission error leaves billing collection available. [Network usage API](https://techdocs.akamai.com/linode-api/reference/get-transfer) · [Transfer pools](https://techdocs.akamai.com/cloud-computing/docs/network-transfer-usage-and-costs) · [Provider audit](../audits/linode.md)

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
