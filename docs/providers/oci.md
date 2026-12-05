# Oracle Cloud Infrastructure

Each FinOpsDeck connection reads daily costs for one commercial OCI tenancy through Oracle's Usage API.

## Connect OCI

1. Ask an OCI administrator to add the signing user to an IAM group and create a policy at the tenancy root. Replace `<group_name>` with the actual group name. For a group in a named identity domain, use the domain-qualified name where required. [Oracle Cost Analysis permissions](https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm)

   ```text
   Allow group <group_name> to read usage-report in tenancy
   ```

2. In the OCI Console, open your profile, go to **API Keys**, and choose **Add API Key**. Choose **Generate API Key Pair**, download the private `.pem` file, and choose **Add**. OCI also supports registering the public half of an existing RSA key pair. [Oracle API signing keys](https://docs.oracle.com/en-us/iaas/Content/API/Concepts/apisigningkey.htm)
3. Copy `tenancy`, `user`, and `fingerprint` from the **Configuration File Preview** into the matching fields in FinOpsDeck. Enter the tenancy's home region identifier and upload the matching unencrypted RSA private key in PKCS#1 or PKCS#8 PEM format. [OCI SDK guidance on the tenancy home region](https://github.com/oracle/oci-python-sdk/issues/679)

## Cost data and history

FinOpsDeck signs a read-only `RequestSummarizedUsages` POST to `https://usageapi.<region>.oci.oraclecloud.com/20200107/usage`. Each snapshot or historical request reads one complete UTC day in `COST` mode, grouped by `service`, `resourceId`, and `currency`. The selected region sets the API endpoint. The query covers the connected tenancy. [Cost Analysis Usage API](https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm) · [OCI request signatures](https://docs.oracle.com/en-us/iaas/Content/API/Concepts/signingrequests.htm)

| Metric | What it reports |
| --- | --- |
| `daily_cost` | Tenancy total for the reported day and currency |
| `daily_service_cost` | Total for each reported service and currency |
| `daily_resource_cost` | Cost for each reported resource and currency |

The amounts come from Oracle's `computedAmount` field. Oracle says Cost Analysis data can take up to 48 hours to appear, so the regular snapshot reads the latest UTC day that ended at least 48 hours ago. Historical imports read the selected date. The dashboard keeps computed costs separate from invoice totals. Free Tier allowances and remaining trial credits are available separately in OCI. [Oracle Cost Analysis](https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm)

The collector reads up to eight pages of 50 grouped rows per day. If the API still has a continuation after that budget, the collection reports an error and publishes no partial total. The reported cost scope includes all regions for the tenancy. The supported identity realm is commercial OC1.

## Month-end forecast

Open **Costs** for the current UTC month-end estimate. Select one connection there when you have several saved OCI connections. FinOpsDeck extends the average of the saved tenancy-wide `daily_cost` readings separately in each original currency. The estimate requires at least three mature UTC days and a complete reading for every mature day since the month began. A day qualifies 48 hours after it ends. Use **Import history** on the selected connection to collect an unrecorded mature day. Oracle can revise published amounts. [Oracle Cost Analysis](https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm)

The forecast covers the reported consumption costs. Invoices, prepaid balances, and the separate fixed-cost report supply other financial evidence. FinOpsDeck reads its saved data when it displays the forecast. [Forecast coverage](../billing-coverage.md#month-end-forecasts)

Regular collection can save the first forecast for each native currency before the target UTC date closes. The model uses the mature prefix available on that date. The daily score requires an eligible actual from the same tenancy at least 48 hours after the target date ends. The previous-month comparison uses the forecast issued with seven reporting days remaining and a mature signed Cost Analysis amount for every day. Later revisions can change the actual amount and the error. Migration 0123 extends the shared forecast sample table and keeps earlier captures. The implementation uses the existing Cost Analysis request, schedule and Queue jobs. Real-tenancy verification remains open. [Forecast API](../api.md#rest)

## Compare proprietary cost reports

In the OCI Console, open **Billing & Cost Management → Cost and Usage Reports** and download the proprietary Cost CSV parts for each period. OCI generates these reports for metered tenancies. In FinOpsDeck, open **Costs → Compare cost changes → Compare OCI cost reports**. Select all parts for each period. Use the older files first, with two closed, disjoint UTC ranges under the same tenancies and populated subscription identifiers. Both periods together accept up to 16 CSV or gzip files, 256 KiB of uncompressed CSV, and 1,000 data rows. OCI generates parts independently and can publish late rows and corrections. The coverage shown is the earliest and latest usage time in the supplied rows. [Oracle Cost Reports](https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costusagereportsoverview.htm)

The comparison uses `cost/myCost` in each original currency. It separates usage and unit-price effects where `usage/billedQuantity × cost/unitPrice` exactly equals the amount for each line and where each window has one unit price for the same tenancy, subscription, service, region, compartment, SKU, billing unit, overage status, currency, and resource when provided. The quantity change uses the earlier unit price. The rate change uses the current quantity. Adjustments, incompatible lines, and the remaining amount stay in the residual. Repeated charge references and circular correction chains block the comparison. A currency missing from a period has an unknown comparison amount.

The result is scoped to the upload and is processed for that request. Scheduled collections, project allocations, and the cost ledger have independent source and coverage rules. This route accepts Oracle's proprietary format. [Comparison behavior](../billing-coverage.md#cost-changes)
