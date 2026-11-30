# Datadog organization costs

FinOpsDeck reads the cost of using Datadog for one parent organization, including single-root accounts. An organization that manages multiple sub-organizations can also see the cost Datadog allocates to each one. Use the parent organization's site and credentials. Partner customer accounts are excluded. [Datadog cost details](https://docs.datadoghq.com/account_management/plan_and_usage/cost_details/)

## Connect

1. Sign in to the parent organization. In **Plan & Usage → Usage → Overall**, locate the cost report. Confirm its currency with your billing administrator if the report shows an ambiguous symbol. Enter its three-letter currency code in FinOpsDeck. The Usage Metering cost responses omit currency. FinOpsDeck applies the code you supply to every period read on this connection. If the currency changed, confirm the denomination of historical periods before importing them.
2. Enter the site's `DD_SITE` value. The supported values are `datadoghq.com`, `us3.datadoghq.com`, `us5.datadoghq.com`, `datadoghq.eu`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `uk1.datadoghq.com`, `ddog-gov.com`, and `us2.ddog-gov.com`. For example, use `datadoghq.eu` for the web console at `app.datadoghq.eu`. FinOpsDeck sends requests to that site's fixed HTTPS API origin. [Datadog sites](https://docs.datadoghq.com/getting_started/site/)
3. For a service account, open **Organization Settings → Service Accounts**, select the account and choose **Access Tokens → + New Token**. For a personal access token, use **Personal Settings → Access Tokens → + New Access Token**. Use a token owner with both **Billing Read** (`billing_read`) and **Usage Read** (`usage_read`) permissions. Name the token, select an expiration, select both scopes, and save it. [Service access tokens](https://docs.datadoghq.com/account_management/service-access-tokens/) · [Personal access tokens](https://docs.datadoghq.com/account_management/personal-access-tokens/)
4. Copy the token secret into **Personal or service access token** in FinOpsDeck. Datadog shows the secret once. FinOpsDeck uses it as a Bearer credential for read-only requests.

## What appears in FinOpsDeck

| Metric | Source and meaning |
| --- | --- |
| Finalized monthly account cost | `historical_cost`, `view=summary`, `total_cost`. This is Datadog's reported product cost after month close. Invoice-billed and amortized amounts are unavailable from this report. [Historical cost API](https://docs.datadoghq.com/api/latest/usage-metering/get-historical-cost-across-your-account/) |
| Monthly cost allocated to the organization | `historical_cost`, `view=sub-org`, `total_cost` per organization ID. Datadog allocates charges using relative usage. These amounts break down the account total. [Cost chargebacks](https://docs.datadoghq.com/account_management/plan_and_usage/cost_details/#cost-chargebacks) |
| Monthly product cost by charge type | The summary's `charges[].cost`, grouped by `product_name` and `charge_type`. Each product and charge-type pair has its own amount. Product values and organization allocations are alternative views of the same spending. |
| Estimated month-to-date account cost | `estimated_cost`, `view=summary`, `total_cost` for the current UTC month. Updates can lag usage by up to 72 hours. [Estimated cost API](https://docs.datadoghq.com/api/latest/usage-metering/get-estimated-cost-across-your-account/) |
| Projected end-of-month account cost | `projected_cost`, `view=summary`, `projected_total_cost`. Datadog usually starts publishing its projection around the 12th. FinOpsDeck displays it as an estimated gauge. [Projected cost API](https://docs.datadoghq.com/api/latest/usage-metering/get-projected-cost-across-your-account/) |

A snapshot makes at most four reads. It fetches current estimates and projections, and selects the latest month whose publication deadline has passed. For example, a November 10 snapshot reads September's finalized costs. From November 16 it reads October's. Each month-end history partition reads that one month's finalized account, product, and organization costs in two requests. The history window includes the current calendar month and the preceding 14 months. Empty reports and null amounts stay empty. Reported zero and negative adjustments retain their values. Independent sources can report partial availability. [Historical cost API](https://docs.datadoghq.com/api/latest/usage-metering/get-historical-cost-across-your-account/) · [Cost details and retention](https://docs.datadoghq.com/account_management/plan_and_usage/cost_details/)

## Verification

Experimental integration. Documentation reviewed November 30, 2026. Tests use synthetic responses based on Datadog's published API schemas, with decimal, scope, month-boundary and source-failure cases. An authenticated comparison with a customer's cost report is pending. Review each month's account total, the organization allocations and the currency independently against your parent organization's report.
