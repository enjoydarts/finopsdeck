# AWS Cost Explorer

Administrators can open **AWS Cost Explorer** on a saved AWS connection. The page reads one standard primary billing view and stores the latest successful report for that connection. The capability is **Experimental**. [AWS primary billing views](https://docs.aws.amazon.com/cost-management/latest/userguide/billing-view.html)

## AWS setup

1. Open **Billing and Cost Management → Cost Explorer** in the AWS console. If your account has never used Cost Explorer, choose **Launch Cost Explorer**. AWS can take about a day to prepare current data and longer to make older data available. Review AWS's enablement behavior before activating it for the first time. [AWS enablement and availability](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-enable.html)
2. Grant `ce:GetCostAndUsage` to the IAM user or role behind the keys saved in FinOpsDeck. The Cost Explorer action can use a billing-view ARN. Replace the example account ID with the account behind the connection. Keep the existing Free Tier permissions if you also collect credits and allowances. An organization management account can see its member accounts in its primary view. A member account's primary view covers its own costs and access also depends on the management account's settings. [AWS IAM action and resource](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ce.html) · [Billing views and scope](https://docs.aws.amazon.com/cost-management/latest/userguide/billing-view.html)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ce:GetCostAndUsage",
      "Resource": "arn:aws:billing::123456789012:billingview/primary"
    }
  ]
}
```

3. In FinOpsDeck, open the AWS connection and choose **AWS Cost Explorer**. Select up to 62 completed UTC days and daily totals, daily service amounts, or daily Usage charges by service. Review the selected range and API request charge, then confirm the read. AWS exposes the current month and up to 13 previous months, subject to account history and publication. [AWS time ranges](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-what-is.html)

## Charges and reports

AWS charges USD 0.01 per request against the primary billing view, including pagination. Each confirmed import permits up to three requests for a maximum request charge of USD 0.03 at the published rate. Opening the page, preparing a quote, reading a saved report and scheduled AWS Free Tier collection make no Cost Explorer requests. A failed import may have dispatched a paid request before receiving an error. The report records how many requests completed in the successful run. [AWS Pricing](https://aws.amazon.com/aws-cost-management/aws-cost-explorer/pricing/)

Daily rows show AWS `UnblendedCost` in the returned currency and retain AWS's `Estimated` flag. Charts keep each currency separate for the daily totals or selected service, with gaps for missing amounts. The table includes signed adjustments, explicit zeros, named services whose amounts are unavailable, and unpublished days. Cost Explorer shows a usage-date cost view that AWS can revise. FinOpsDeck publishes these reports on the connection page outside the invoice and FOCUS totals. The [AWS Data Exports import](aws-focus-imports.md) continues to supply the file-based FOCUS cost axes and invoice reconciliation. [Cost Explorer API](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetCostAndUsage.html) · [AWS cost data types](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-exploring-data.html)

A quote expires after ten minutes and applies to the selected connection, credential and administrator session. A completed or failed execution consumes its quote. Reopening the page displays the last successful report for the current credential. If AWS has more pages than the confirmed budget, narrow the date range before preparing another request. If AWS rejects access, check both the organization's Cost Explorer access and the IAM policy on the saved credential. [AWS Cost Explorer access](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-access.html)

## Compare saved costs

Use the latest saved report to compare two days, two seven-day windows, equal elapsed days in adjacent months, or the two most recent complete calendar months. The report's closing UTC date determines the periods. To compare two full months, include both months in the request and end it on the last day of the later month. Switching comparisons reads the saved report and makes no AWS requests.

A currency needs a complete amount for every date in both periods. Only days AWS explicitly marks as non-estimated qualify. Missing dates, unknown estimate status, missing service amounts and reported zeros are shown distinctly. A service report uses the sum of the returned service groups and shows how they contribute to the change. Signed adjustments and original currency precision carry through to the comparison. [AWS time-period results](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_ResultByTime.html)

## Review daily Usage charge anomalies

Choose **Usage charges by service** when preparing a Cost Explorer report. This uses `GetCostAndUsage` with `DAILY`, `UnblendedCost`, grouping by `SERVICE`, and the exact `RECORD_TYPE=Usage` filter. Taxes, fees, refunds, credits, and other charge types are outside this report's scope. The confirmation and three-request maximum also apply to this mode. AWS can revise the captured costs. [AWS charge types](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetDimensionValues.html) · [AWS cost category terminology](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/manage-cost-categories.html)

After the report is saved, select a UTC date in **Usage charge anomalies**. Include the preceding 28 days in the report when available. The assessment requires at least seven comparable days, reuses the workspace's native currency thresholds, and shows the median expected amount, observed amount, exact difference, baseline and reason. Reports open on their last selected date and show whether AWS provided a usable amount for that day. Dates AWS marked estimated and days with unverified, missing, partial or negative amounts are withheld. Explicit zeros count. Each service finding requires an explicit comparable service amount on the eligible dates. Services are evaluated independently, and up to five increases per currency appear in descending difference order. A service's cost increase alone establishes no underlying operational cause. [AWS result status and amounts](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_ResultByTime.html)

The review uses the latest active capture that matches the connection's saved credential. Changing dates, opening the page or querying the read API never contacts AWS. Usage charges stay separate from invoices and FOCUS amounts. The review is on demand and creates no alerts. Real-account capture is still pending. [REST and MCP access](api.md#aws-cost-explorer-usage-anomalies)
