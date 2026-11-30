# ClickHouse Cloud

Connect one ClickHouse Cloud organization per FinOpsDeck connection. FinOpsDeck displays provider-reported usage costs and active credit balances in ClickHouse Credits (CHC). Direct invoices are available in the Cloud Console, and marketplace invoices are available from the billing marketplace. This integration is **Experimental**. [ClickHouse Cloud OpenAPI](https://clickhouse.com/docs/_specs/cloud-openapi.json) · [ClickHouse billing and invoices](https://clickhouse.com/docs/products/cloud/reference/billing/billing-overview) · [Audit](../audits/clickhouse-cloud.md)

## Connect ClickHouse Cloud

1. In the ClickHouse Cloud Console, select the organization to connect. As an organization admin, open **Organization → Users and roles → Roles → Create new role**. Name it **FinOpsDeck Billing Reader**. [Manage custom roles](https://clickhouse.com/docs/products/cloud/guides/security/cloud-access-management/manage-custom-roles)
2. In the role editor, choose **Allow → Organization**. Enable **Access organization** (`control-plane:organization:view`) for the usage cost report and **View billing** (`control-plane:organization:view-billing`) for inference usage and active balances. Click **Create role**. [Console permissions](https://clickhouse.com/docs/products/cloud/reference/security/console-roles) · [ClickHouse Cloud OpenAPI](https://clickhouse.com/docs/_specs/cloud-openapi.json)
3. Open **Organization → API keys → New API key**. Enter **FinOpsDeck** as the key name, choose an expiration, and assign **FinOpsDeck Billing Reader** under permissions. Click **Generate API Key**. Copy **Key ID** and **Key secret** into the corresponding FinOpsDeck fields before closing the screen. ClickHouse displays the values only once. [Managing API keys](https://clickhouse.com/docs/products/cloud/features/admin-features/api/openapi)
4. Click the organization name in the console sidebar and select **Organization details**. Use the copy icon next to **Organization ID** and paste the value into FinOpsDeck. Use the ID for the same organization that issued the key. [Find the ClickHouse Cloud organization ID](https://github.com/ClickHouse/clickhouse-docs/blob/main/docs/cloud/managed-postgres/openapi.md#organization-id)

## Usage costs and balances

| Report | Measurements |
| --- | --- |
| Organization usage | `daily_usage_cost` uses the API’s `grandTotalCHC` for the day. The separate resource measurements use the provider totals for each warehouse, service, and ClickPipe. The resource IDs include their parent warehouse and service where applicable. |
| Usage meters | Resource-level CHC for warehouse storage and backups, service and ClickPipe compute, ClickPipe transfer and initial load or resync, service public transfer, and four service inter-region transfer tiers. A meter appears when ClickHouse supplies it for the applicable entity. |
| AI inference | Daily organization, provider/model, and meter cost at list price, plus consumption in millions of tokens and the average CHC price per million tokens for each meter. Typical meters cover input, output, cache reads, and several cache write durations. |
| Active credits | The provider-reported organization balance of remaining credits, plus credits granted, spent, and remaining for each active prepaid or trial grant. Grant records include the balance type and the validity period. |

The organization totals come directly from their respective reports. The resource and meter readings describe the same usage at finer levels. Read the inference report independently, since it reports list-price usage and linked Claude Platform billing can place the actual charges on a separate Anthropic invoice. [Usage cost API](https://clickhouse.com/docs/products/cloud/api-reference/billing/get-organization-usage-costs) · [Inference usage API](https://clickhouse.com/docs/products/cloud/api-reference/billing/inference-usage-cost-get) · [Linked Claude billing](https://clickhouse.com/docs/products/cloud/features/ai-ml/linked-billing-claude-platform)

## History and freshness

A snapshot reads the previous completed UTC day and timestamps current credit balances when their response arrives. Historical imports request one completed UTC day at a time with the same inclusive start and end date. ClickHouse allows at most 31 days per usage request. The actual history depends on available reports for the organization. Active credit balances are available only as current snapshots. [Usage cost API](https://clickhouse.com/docs/products/cloud/api-reference/billing/get-organization-usage-costs) · [Inference usage API](https://clickhouse.com/docs/products/cloud/api-reference/billing/inference-usage-cost-get) · [Active credit balance API](https://clickhouse.com/docs/products/cloud/api-reference/billing/credit-balances-get)

ClickHouse can revise unlocked usage records. FinOpsDeck marks unlocked measurements and their report total as estimated. An empty usage report yields no daily measurement. A reported zero on a valid row appears as zero. When a report fails, FinOpsDeck keeps independently complete reports available. An empty active grant list with a reported total of zero shows zero remaining credits. [ClickHouse Cloud OpenAPI](https://clickhouse.com/docs/_specs/cloud-openapi.json)
