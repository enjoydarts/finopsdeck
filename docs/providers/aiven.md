# Aiven

Each connection reads billing for one Aiven organization. It uses organization-wide invoices and monthly marketplace fee reports across the organization's billing groups. [Aiven billing and payment](https://aiven.io/docs/platform/concepts/billing-and-payment)

## Connect Aiven

1. In the Aiven Console, an organization admin opens **Admin → Application users → Create application user** and creates a dedicated user for FinOpsDeck. [Manage application users](https://aiven.io/docs/platform/howto/manage-application-users)
2. Under **Admin → Permissions → Grant permissions → Grant to users**, select the application user. Choose the organization as the resource, select **View billing** (`organization:billing:read`), and click **Grant permissions**. [Manage permissions](https://aiven.io/docs/platform/howto/manage-permissions) · [Organization permissions](https://aiven.io/docs/platform/concepts/permissions)
3. Open the application user under **Admin → Application users**. In **Authentication tokens**, click **Generate token**, choose its session duration, and generate the token. Copy it into the **Application token** field in FinOpsDeck before closing the dialog. [Manage application tokens](https://aiven.io/docs/platform/howto/manage-application-users)
4. In **User information → Organizations**, copy the ID of the same organization into **Organization ID**. [Get resource IDs](https://aiven.io/docs/platform/reference/get-resource-IDs)

## Costs and history

| Metric | Source and scope |
| --- | --- |
| `invoice_total` | Sum of issued invoice totals including tax, across billing groups, separately for each original billing period and currency |
| `invoice_project_cost` | Sum of invoice line amounts attributed to each project |
| `invoice_service_cost` | Sum of invoice line amounts attributed to each service within a project |
| `marketplace_cost` | Organization total of Aiven-reported marketplace metering in USD before taxes and credits |
| `marketplace_project_cost` | Monthly marketplace charges attributed to each project |
| `marketplace_service_cost` | Monthly marketplace charges attributed to each named service within a project |

A snapshot reads invoices for billing periods starting in the previous UTC calendar month and marketplace metering for the current UTC month. A historical import reads both sources for a completed calendar month at its last UTC date. Aiven provides marketplace metering from October 2024. Current-month metering grows as Aiven finalizes usage. The marketplace invoice determines the final marketplace charge. [Aiven billing API](https://api.aiven.io/doc/)

Invoice totals use the issued invoice's local-currency `total`. Eligible invoice states are `paid`, `due`, `mailed`, `failed_credit_card_charge`, `failed_no_credit_card`, and `uncollectible`. Collection keeps estimates, accruals, waivers and marketplace metering out of the invoiced total. An empty invoice list produces no amount. If an invoice only supports downloads, FinOpsDeck withholds project and service allocations for its currency and period. Complete periods and other currencies remain available. Taxes, group charges and lines without a resource can cause these figures to differ from the invoice total. [Organization invoice schema](https://api.aiven.io/doc/openapi.json)

Every collection reads at most 16 requests, using the organization-scoped endpoints for invoices, invoice lines, billing groups and marketplace fee breakdowns. If a source cannot be read completely within that budget or a request fails, FinOpsDeck reports the source error and withholds its partial figures. A complete invoice total remains available when breakdowns fail. A throttled request stops the remaining reads and preserves the provider’s retry deadline when supplied. [Aiven API](https://api.aiven.io/doc/) · [Organization billing endpoint migration](https://aiven.io/changelog/15d24b73-9ec6-4d44-ad46-caa76126dc3f)

Aiven assigns credits to billing groups. The connection collects charges and invoice totals. Balances, unused trial credits and free-plan capacity require separate data. [Aiven credits](https://aiven.io/docs/platform/howto/credits) · [Audit and verification](../audits/aiven.md)
