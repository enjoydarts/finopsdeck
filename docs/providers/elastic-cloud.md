# Elastic Cloud

FinOpsDeck reads one Elastic Cloud organization's daily consumption in Elastic Consumption Units (ECU), active prepaid credits, and reported payments for eligible paid invoices. Hosted deployments, Serverless projects and organization services appear under the instance IDs returned by Elastic's billing system. A Hosted instance ID identifies the deployment's Elasticsearch resource. [Elastic billing integration and field definitions](https://www.elastic.co/docs/reference/integrations/ess_billing)

## Connect an organization

1. Open **Organization** in the Elastic Cloud Console and copy the **Organization ID**. [Organization page](https://cloud.elastic.co/account/members)
2. Open **Organization → API keys → Create API key**. Enter a name and expiration, then assign the **Billing admin** organization role. An organization owner can create the key. A user with permission to manage workload credentials can also create it if they hold the billing role. [Create an Elastic Cloud API key](https://www.elastic.co/docs/deploy-manage/api-keys/elastic-cloud-api-keys)
3. Click **Create API key**, copy the generated key, and paste it with the organization ID into FinOpsDeck. FinOpsDeck uses GET requests to the fixed billing origin. Elastic's Billing admin role also allows its holder to manage billing details. [Elastic organization roles](https://www.elastic.co/docs/deploy-manage/users-roles/cloud-organization/user-roles)

## Reported metrics

| Measure | Scope and interpretation |
| --- | --- |
| Daily consumption | The organization's reported `total_ecu` for one completed UTC day. Elastic describes usage breakdowns as estimates before credits, allowances and discounts. [Usage estimates](https://www.elastic.co/docs/deploy-manage/cloud-organization/billing/monitor-analyze-usage) |
| Daily instance and SKU consumption | Each instance's own `total_ecu` and its SKU line totals. SKU keys preserve the instance type, instance ID, line type, SKU and native unit. Repeated lines with those same identifiers are combined with decimal arithmetic. Each level describes the same consumption. The reported instance ID is used as the label when its name is unavailable. [v2 instance costs](https://www.elastic.co/docs/api/cloud-billing/operation/operation-getcostsbyinstancesv2) |
| Prepaid balance and purchased quantity | Sums of `ecu_balance` and `ecu_quantity` across active `prepaid_consumption` lines. The balance is a current snapshot. Elastic provides this data for direct annual and multiyear prepaid contracts. An empty list yields no reading. [Elastic credit stream](https://www.elastic.co/docs/reference/integrations/ess_billing) |
| Reported payments on paid invoices | A separate record for each paid invoice with a reported payment currency and an amount that matches the invoiced cents after conversion to currency units. The record uses the payment amount and currency, and retains the issue date, invoice number and original service period. The API's invoice rows lack a separate invoice currency, so these readings appear as reported payments without a FOCUS billed-cost value. [Billing history response](https://www.elastic.co/docs/api/cloud-billing/operation/operation-gethistoryv1) |

ECU measures metered consumption. The price paid for an ECU can vary with the contract and currency. FinOpsDeck keeps ECU readings out of monetary invoice totals. [Elastic Consumption Units](https://www.elastic.co/docs/deploy-manage/cloud-organization/billing/ecu)

## Collection and coverage

Every sync first checks `/api/v1/billing/organization/{organizationId}/history`. Elastic restricts billing history to organization owners and billing admins. A successful response with no history entries satisfies the check. A resource-scoped key can receive a successful but filtered response from the v2 cost API. The organization-level check must succeed before FinOpsDeck reads daily totals and prepaid credits. [Billing history access](https://www.elastic.co/docs/deploy-manage/cloud-organization/billing/view-billing-history) · [Cost API access](https://www.elastic.co/docs/api/cloud-billing/operation/operation-getcostsbyinstancesv2)

A snapshot reads the previous UTC day from `/api/v2/billing/organizations/{organizationId}/costs/instances`, eligible paid invoices from billing history, and current credits from `/api/v1/billing/organization/{organizationId}/line_items`. A historical request reads one closed UTC day and selects invoices issued on that date. Historical collection starts on January 1, 2021, following the lower bound and daily time windows in Elastic's billing integration. [Elastic daily collector](https://github.com/elastic/integrations/blob/main/packages/ess_billing/data_stream/billing/agent/stream/cel.yml.hbs)

FinOpsDeck preserves reported zeros and returns successful sources alongside errors from independent sources. An omitted total or payment currency yields no reading. Marketplace invoices are available through the marketplace, and trial availability and included allowances vary by plan. FinOpsDeck reads billing data and does not calculate remaining free allowance. The SDK caps each response at 256 KiB, so a large report can produce a size error. [Billing models](https://www.elastic.co/docs/deploy-manage/cloud-organization/billing/billing-models) · [Trial limitations](https://www.elastic.co/docs/get-started/evaluate-elastic)

Verification level **Experimental**. Checked against Elastic's published API, first-party integration and synthetic fixtures on November 30, 2026. Live account comparison remains open. [Provider audit](../audits/elastic-cloud.md)
