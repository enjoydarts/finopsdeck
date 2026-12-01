# GPU and storage accounts

Each connection covers the account or organization identified by its credential. The collectors call official HTTPS read endpoints. The fixtures represent the published schemas. Authenticated live verification is pending.

## Vast.ai

Create a scoped Cloud API key under **Vast.ai Console → API Keys** with the `user_read` permission category. The collector reads `GET https://console.vast.ai/api/v0/users/current/` and keeps only the signed balance. The balance can fall below zero. Vast describes it as the value of prepaid credits and denominates payments in USD. [Authentication](https://docs.vast.ai/api-reference/authentication) · [Permissions](https://docs.vast.ai/api-reference/permissions) · [Balance schema](https://docs.vast.ai/api-reference/accounts/show-user) · [USD terms](https://vast.ai/terms) · [Audit](../audits/vast_ai.md)

## Runpod

Create an API key under **Runpod Console → Settings → Credentials → API Keys** with `billing:read`. Create the key inside the team if you intend to monitor a team account. The API key selects its own account or team. [Key setup](https://docs.runpod.io/get-started/credentials)

- `GET https://api.runpod.io/v2/billing` verifies and imports completed UTC days in USD. Pods, Serverless, network volumes and clusters have separate account-wide resource reports. Product and resource details stay visible alongside the account total. [Billing history schema](https://docs.runpod.io/api-reference-v2/billing/get-aggregated-billing-history)
- `GET /v2/billing/balance` supplies the signed balance for prepaid accounts. Optional `account:read` allows `GET /v2/account/limits` to read current spend rate and finite limits on eligible accounts. [Runpod audit](../audits/runpod.md)

## Hyperstack

Generate an API key under **Hyperstack Console → API Keys** while signed into the billing organization. Use a user with billing visibility and only the permissions required for that user. The API key is associated with the user in that organization and can have broader resource access. [Organizations and API keys](https://docs.hyperstack.cloud/docs/resource-management/organization/)

Use `billing:view` for the previous-day report and the active and inactive resource reports. Grant `billing:credit-view` for the credit balance and threshold. The collector sends four independent reads using the `api_key` header. The previous-day report records its collection time. Resource amounts and durations are lifetime observations. [Hyperstack audit](../audits/hyperstack.md)

## IONOS Cloud

In the Data Center Designer, open **Management → Token Manager**, select **Generate Token**, and copy the Token Value. Use a Contract Owner or administrator authorized to view invoices. Administrators of reseller subcontracts lack invoice access. The token follows the user's permissions. [Token Manager](https://docs.ionos.com/cloud/set-up-ionos-cloud/management/identity-access-management/token-manager) · [Billing API](https://api.ionos.com/docs/billing/v3/)

`GET https://api.ionos.com/billing/invoices/{YYYY-MM}` returns invoices for the authenticated user's visible billing profiles. FinOpsDeck records each posted net invoice amount, available meter quantities and amounts, and a separate net total by currency for the posting month. A snapshot requests the previous complete UTC calendar month. Historical import requests the selected posting month. A period without posted invoices produces no observations. [Invoice schema](https://api.ionos.com/docs/billing/v3/#operation/invoicesFindByPeriod) · [Provider audit](../audits/ionos-cloud.md)

## Compute Network

Create a bearer API key in the Compute Network dashboard. The same key can make metered requests. `GET https://api.compute.tech/v1/balance` returns the available balance in USD and credits, plus lifetime credits deposited and consumed. Credit counts retain the published units, and the USD amount comes directly from the response. [Balance schema and credential](https://docs.compute.tech/api#balance)

## Wasabi

Under **Wasabi Console → Access Keys**, create an access-key pair with account-level Stats API permission. Use a dedicated sub-user with the required Stats API access where supported. Root access keys have full administrative access. The collector sends the two values in the documented `Authorization` header to the fixed Stats API only. [Key setup](https://docs.wasabi.com/apidocs/generating-a-wasabi-stats-api-key) · [Authentication](https://docs.wasabi.com/apidocs/authentication-with-wasabi-stats-api)

`GET https://stats.wasabisys.com/v1/standalone/utilizations` reads the standalone account's total across buckets, with a date range covering one UTC day. The selected record must match both day boundaries and come from a complete returned page. Metrics include raw active storage, storage with object size minimums, deleted storage, upload and download bytes, and API calls. The collector keeps storage gauges separate from daily usage totals and imports a historical day by its original boundaries. [Standalone utilization](https://docs.wasabi.com/apidocs/stats-api-get-v1standalone-utilizations) · [Metrics definitions](https://docs.wasabi.com/apidocs/billing-and-utilization-metrics)

## Atlas Cloud

In the Atlas Cloud console, open **API Keys** and create a **Model API key**. The account identity must have account balance and account-level model billing read permissions. Model keys can also run metered requests. [Billing API permissions](https://www.atlascloud.ai/docs/public-api)

- `GET https://api.atlascloud.ai/public/v1/balance` records five USD wallet balances and four separate enterprise credit-line amounts. A successful balance response identifies the account for the same collection. [Balance schema](https://www.atlascloud.ai/docs/public-api/balance)
- `GET /public/v1/model-costs` and `GET /public/v1/model-usage` report eligible costs and requests, tokens, images, and video seconds for a closed UTC day. Each lookup requires account scope and complete coverage. A separate cursor walk preserves model and key details. History uses the selected closed day. [Atlas Cloud audit](../audits/atlas_cloud.md)
