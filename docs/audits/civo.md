# Civo provider audit

Reviewed December 1, 2026. **Experimental.** Four documented Cloud API sources are covered by synthetic fixtures. Invoice reconciliation and the permissions of a real connection remain unverified. [Collector tests](../../packages/providers/test/civo.test.ts) · [API documentation](https://www.civo.com/api)

| Capability | Verification | Scope |
| --- | --- | --- |
| Resource usage and history | Experimental | Metered resources reported by the authenticated account's Charges API, including activity across regions. |
| Account quotas | Experimental | Native current usage and capacity for the entire account. |
| Resources and offerings | Experimental | Resources appearing in the metered usage interval, visible regions and instance-size configurations. |
| Issued invoices, monetary balance, account-effective prices and native FOCUS | Planned | The connected read endpoints supply quantities and capacity. The provider's billing dashboard supplies issued invoices and credit information. |

## Access and source contract

In Civo Dashboard, open the account's Profile → Security page and copy its API key. Organization keys are assigned to individual accounts. FinOpsDeck sends the selected account's key in the bearer header to fixed HTTPS GET routes on `api.civo.com`. The same key can administer infrastructure in Civo. The connector keeps only the validated fields needed for display and discards response labels, raw payloads and account contact fields. [API keys](https://www.civo.com/docs/account/api-keys)

| Source | Request | Readings |
| --- | --- | --- |
| `civo-account-quota` | `GET /v2/quota` | Account-wide usage and limits for compute, memory in MB, disk in GB, volumes, snapshots, addresses, subnets, networks, security groups and rules, ports, load balancers, object storage, and database resources. Preserve the documented current and lifetime counts independently. Normalize a capacity only when both sides come from the same snapshot. [Official client quota schema](https://github.com/civo/civogo/blob/master/quota.go) |
| `civo-daily-charges` and `civo-month-to-date-charges` | `GET /v2/charges?from=<RFC3339>&to=<RFC3339>` | Retain `num_hours` and optional `size_gb` per region, product code and native product ID. The account count counts distinct reported identities by region. The response does not supply a monetary amount. |
| `civo-regions` | `GET /v2/regions` | Count regions visible to the connection and preserve each reported default-region and out-of-capacity flag. |
| `civo-sizes` | `GET /v2/sizes` | Preserve instance size cores, memory in MB, disk in GB and whether the size can be selected. Size specifications describe offerings. |

The quota request uses the authenticated account without the optional system-account name parameter. Attached or stopped resources may continue occupying quota and incurring charges. Limits reflect account allocations and do not establish a free tier. [Quota API](https://www.civo.com/api/quota) · [Account quota](https://www.civo.com/docs/account/quota) · [Region list](https://www.civo.com/api/regions) · [Instance sizes](https://www.civo.com/api/sizes)

## Time, aggregation and currency

A snapshot reads the previous closed UTC day and the current UTC month through the application observation time. A backfill reads the requested closed UTC day. The API accepts a range no longer than 31 days. Civo's published material gives no guaranteed retention period for this endpoint. FinOpsDeck interprets source offsets and validates every segment against the requested UTC range. Only disjoint segments for the same region, product code and native resource are combined. Overlapping instance sizes for the same native ID make the report unavailable. Volume capacity is the largest reported integer size for the documented volume code. Daily and month-to-date windows overlap and remain independent. The provider can return zero hours, no chargeable resources, or an unavailable field. Each case has a separate representation. [Charges API](https://www.civo.com/api/charges) · [Official client field types](https://github.com/civo/civogo/blob/master/charge.go)

Civo bills in USD and describes tax as additional where applicable. This does not attach a currency or pricing method to `num_hours`. Volume capacity, example rates, resource hours, invoices, tax and prepaid credits represent different information. The current sources produce no FOCUS cost records, including no BilledCost, EffectiveCost, ListCost or ContractedCost. The provider's separate posted prices and invoices require verified SKU rates, dates, contract terms and tax treatment before amounts can be mapped. [Civo billing](https://www.civo.com/docs/account/billing)

## Bounds, errors and remaining sources

One snapshot uses at most five requests. The four endpoints publish single response bodies. A dated request can be narrowed to a closed day for history. A partial HTTP response, continuation header, repeated or overlapping segment, malformed count or mixed-window report sets the affected source to unavailable. Successful sources still update their own readings. The SDK enforces response and time budgets and handles HTTP 429 using retry metadata when supplied. The audited API pages publish no numeric request quota or guarantee of publication freshness. A bounded report that cannot be read in full contributes no quantities.

Separate regional APIs exist for virtual machines, Kubernetes, volumes and other product inventories. Active configuration and unmetered resources from those product-specific APIs are Planned. The metered report already includes eligible usage from resources that are absent from current inventory. Scheduled snapshots and backfill fixtures exercise normal, missing, zero, signed-offset, overlap, out-of-period, denied, rate-limited and partial results. [Product and region coverage](https://www.civo.com/docs/overview/regions) · [Instance APIs](https://www.civo.com/api/instances)
