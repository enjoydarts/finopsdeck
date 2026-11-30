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

Use a dedicated account subuser with permission to read billing details, or a **Limited access** member with **Billing access** in the target workspace. Open **API tokens** in Account or workspace settings, choose **Add new API token**, set an expiration, and leave token creation privileges disabled. [Token setup](https://upcloud.com/docs/guides/managing-api-tokens/) · [Workspace token scope](https://upcloud.com/docs/getting-started/workspaces/api-tokens/)

- `GET https://api.upcloud.com/1.3/account/billing/summary/{YYYY-MM}` returns cumulative usage charges in the reported currency. FinOpsDeck selects the current and previous month labels in UTC. It displays account and resource charges as estimated for the current month and as reported for the previous month. It also shows resource usage time when UpCloud supplies it. Historical import requests an exact completed month. Invoice, tax, and payment data are unavailable from this report. [Billing summary](https://developers.upcloud.com/api/1.3/account#get-monthly-billing-summary-with-resource-details)
- `GET /1.3/account/current_network_usage` reports bytes sent and the allowance accrued, projected, and added per hour. The report's UTC update time determines the month for cumulative readings. [Network usage](https://developers.upcloud.com/api/1.3/account#get-current-network-usage) · [Provider audit](../audits/upcloud.md)

## Leaseweb

As a Master or Admin user, select the customer account and open **Customer Portal → Administration → API Key → Add API Key**. Set **GET** as the only allowed request method and copy the key while it is shown. The collector sends it in `X-LSW-Auth`. Use a connection for each customer account. [Key setup and permissions](https://kb.leaseweb.com/kb/customer-portal-api/customer-portal-api-api-key-management/) · [Linked accounts](https://kb.leaseweb.com/kb/managing-your-account/customer-portal-api-account-management-managing-your-account-managing-linked-customer-accounts/)

`GET https://api.leaseweb.com/invoices/v1/invoices` reads the previous closed UTC issue month during sync and the selected closed month during historical import. The collector verifies all pages within a budget of eight requests. `PAID`, `OPEN`, and `OVERDUE` rows supply per-invoice amounts and monthly totals by native currency. Sync also reports the current outstanding amount for each listed invoice where available. The invoice creation date supplies the posting month shown in charts. Forecast and project spend totals require separate usage or billing-period evidence. [Invoices API](https://developer.leaseweb.com/docs/#tag/invoices) · [Provider audit](../audits/leaseweb.md)

## Civo

Copy the key for the account under **Civo Dashboard → Profile → Security**. Civo's account key can also administer infrastructure. Organizations may have several keys, each tied to a single account. [Key setup](https://www.civo.com/docs/account/api-keys)

`GET https://api.civo.com/v2/quota` reports usage and limits for instances, CPU cores, memory, disk capacity, volumes, snapshots, and public IPs across the account. Memory and disk retain the vendor's MB and GB units. Explicit zeroes are accepted and missing measures are omitted. [Quota schema](https://www.civo.com/api/quota) · [Account-wide scope](https://www.civo.com/docs/account/quota)

## Hostinger

Generate an expiring token under **hPanel → API**. The bearer token inherits the user's privileges, which can include placing paid orders. [API setup](https://www.hostinger.com/support/10840865-what-is-hostinger-api/) · [Authentication reference](https://docs.hostinger.com/api-reference/overview)

`GET https://developers.hostinger.com/api/billing/v1/subscriptions` lists subscriptions for the account. The active count uses the API's `active` status. Each auto-renewed subscription with a future `next_billing_at` and a reported `renewal_price` contributes its next estimated amount, converted from cents in the reported currency. Subscription renewal estimates are separate from billed cost. [OpenAPI specification](https://developers.hostinger.com/openapi/openapi.json)
