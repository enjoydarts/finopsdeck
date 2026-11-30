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
