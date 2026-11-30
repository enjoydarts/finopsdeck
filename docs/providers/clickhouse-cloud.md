# ClickHouse Cloud

Connect one ClickHouse Cloud organization per FinOpsDeck connection. The Cloud API reports usage cost and active credit balances in ClickHouse Credits (CHC). ClickHouse and its cloud marketplaces issue final invoices separately. FinOpsDeck displays the API amounts in credits and leaves currency and invoice totals unset. [ClickHouse Cloud OpenAPI](https://api.clickhouse.cloud/v1) · [ClickHouse billing and invoices](https://clickhouse.com/docs/products/cloud/reference/billing/billing-overview)

## Connect ClickHouse Cloud

1. In the ClickHouse Cloud Console, select the organization to connect. As an organization admin, open **Organization → Users and roles → Roles → Create new role**. Name it **FinOpsDeck Billing Reader**. [Manage custom roles](https://clickhouse.com/docs/products/cloud/guides/security/cloud-access-management/manage-custom-roles)
2. In the role editor, choose **Allow → Organization**. Enable **Access organization** (`control-plane:organization:view`) for the usage cost report and **View billing** (`control-plane:organization:view-billing`) for inference usage and active balances. Click **Create role**. [Console permissions](https://clickhouse.com/docs/products/cloud/reference/security/console-roles) · [ClickHouse Cloud OpenAPI](https://api.clickhouse.cloud/v1)
3. Open **Organization → API keys → New API key**. Enter **FinOpsDeck** as the key name, choose an expiration, and assign **FinOpsDeck Billing Reader** under permissions. Click **Generate API Key**. Copy **Key ID** and **Key secret** into the corresponding FinOpsDeck fields before closing the screen. ClickHouse displays the values only once. [Managing API keys](https://clickhouse.com/docs/products/cloud/features/admin-features/api/openapi)
4. Click the organization name in the console sidebar and select **Organization details**. Use the copy icon next to **Organization ID** and paste the value into FinOpsDeck. Use the ID for the same organization that issued the key. [Find the ClickHouse Cloud organization ID](https://github.com/ClickHouse/clickhouse-docs/blob/main/docs/cloud/managed-postgres/openapi.md#organization-id)

## Usage costs and balances

| Report | Measurements |
| --- | --- |
| Organization usage | `daily_usage_cost` uses the API’s `grandTotalCHC` for the day. The separate resource measurements use the provider totals for each warehouse, service, and ClickPipe. The resource IDs include their parent warehouse and service where applicable. |
| Usage meters | Resource-level CHC for storage, backup, compute, ClickPipes data transfer and initial load or resync, public data transfer, and four inter-region data transfer tiers. A meter appears when reported by ClickHouse. |
| AI inference | Daily organization, provider/model, and meter cost at list price, plus consumption in millions of tokens and the average CHC price per million tokens for each meter. Typical meters cover input, output, cache reads, and several cache write durations. |
| Active credits | The provider-reported organization balance of remaining credits, plus credits granted, spent, and remaining for each active grant. Grant records include the balance type and the validity period. |

The organization totals come from their respective reports. Resource and meter measurements describe allocations and display separately. The AI inference report is a separate list-price view and FinOpsDeck does not add it to organization usage. The organization usage API exposes credit costs for database and ingestion meters, with native token quantities available in the inference API. [Usage cost API](https://clickhouse.com/docs/products/cloud/api-reference/billing/get-organization-usage-costs) · [Inference usage API](https://clickhouse.com/docs/products/cloud/api-reference/billing/inference-usage-cost-get) · [Active credit balance API](https://clickhouse.com/docs/products/cloud/api-reference/billing/credit-balances-get)

## History and freshness

A snapshot reads the previous completed UTC day and the current active credit balance. Historical imports request one completed UTC day at a time with the same inclusive start and end date. ClickHouse allows at most 31 days per usage request and publishes no historical retention limit for these reports. Historical availability depends on the organization and the API. Active credit balances are available only as current snapshots. [Usage cost API](https://clickhouse.com/docs/products/cloud/api-reference/billing/get-organization-usage-costs) · [Inference usage API](https://clickhouse.com/docs/products/cloud/api-reference/billing/inference-usage-cost-get) · [Active credit balance API](https://clickhouse.com/docs/products/cloud/api-reference/billing/credit-balances-get)

ClickHouse can revise unlocked usage records. FinOpsDeck marks unlocked measurements and their report total as estimated. Empty usage reports produce no daily amount. If a report is incomplete, returns a different date, or cannot be retrieved, FinOpsDeck withholds that report and keeps independently complete reports available. An explicit zero remaining balance from a complete balance report is shown as zero. [ClickHouse Cloud OpenAPI](https://api.clickhouse.cloud/v1)
