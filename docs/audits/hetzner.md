# Hetzner Cloud provider audit

Reviewed December 1, 2026. **Experimental.** A read-only Cloud API token belongs to one project. The connector uses the fixed Cloud hostname and bearer authentication. An account with several projects requires a token for each project. Staging had no connected Hetzner project. Verification used the published OpenAPI and synthetic responses. [API reference](https://docs.hetzner.cloud/reference/cloud) · [OpenAPI](https://docs.hetzner.cloud/cloud.spec.json) · [Create a project API token](https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/)

## Current resources

| Source | What FinOpsDeck records |
| --- | --- |
| Servers and load balancers | Native inbound, outbound and included traffic in bytes for the provider’s current billing period. Each nullable server field is independent. A reported zero is retained. Server-type cores, memory and disk capacity, backup activation, and load-balancer-type connection, service, target and certificate limits are separate readings. |
| Volumes and images | Provisioned volume size in GB, snapshot and backup stored image size, and the disk size inside the image in GB. Hetzner identifies the stored size as the snapshot billing dimension. Backup billing uses a percentage of the server base charge. Deleted images do not contribute to current inventory. |
| Primary and Floating IPs | Resource membership and current assignment status. Location and IP version select a rate. The connector does not persist addresses or DNS pointer records. |
| Networks, firewalls, placement groups, certificates, DNS zones and SSH keys | Inventory and a current count per family. Certificate contents, key material, zone records, addresses, targets and firewall rules are outside the stored fields. |

Counts cover the selected project and resource family. Pages request eight items in ascending ID order. The collector checks the page number, requested size, preceding and following pages, published totals when present, ID order and the optional legacy Link header. A terminal success provides deletion evidence for that family. A denied or malformed family leaves previous members intact and permits other families to continue. An independently denied pricing request preserves inventory. Without a provider snapshot token, simultaneous creation and deletion can change membership during a scan. [Cloud pagination](https://docs.hetzner.cloud/reference/cloud#pagination) · [Link header deprecation](https://docs.hetzner.cloud/changelog#2026-10-12-link-header-deprecation)

## Rates and billing

The project’s pricing endpoint supplies the owner’s currency and VAT. The connector matches each observed server or load balancer to its type ID and location, and each IP to its type and location. It stores net and gross hourly or monthly list prices, plus the applicable price per TB or GB-month. The rate snapshot uses the response receipt time. The resource list supplies membership. A price-list entry alone cannot establish that the customer owns an item or that the provider has stock. [Get pricing](https://docs.hetzner.cloud/reference/cloud#pricing-get-all-prices) · [Location and currency rules](https://docs.hetzner.com/cloud/general/locations/)

Traffic usage follows calendar months. The API omits precise billing boundary timestamps from these resources, so the connector leaves their start and end unset. Incoming and internal traffic can be free. Hetzner bills eligible outgoing overage in 100 MB increments, rounds partial server hours up, applies a monthly cap and can charge for powered-off servers. Additional services and owner-specific VAT affect the invoice. FinOpsDeck therefore records rate gauges and resource usage with zero inferred FOCUS charges. [Traffic rules](https://docs.hetzner.com/robot/general/traffic/) · [Cloud billing FAQ](https://docs.hetzner.com/cloud/billing/faq/)

## Historical operations

For servers and load balancers the connector requests the preceding closed UTC day, or a user-selected complete day within the last 30 days. It requests a five-minute interval and verifies the returned range and step. A peak requires one sample in every five-minute bucket. The optional next-midnight sample is excluded. Missing intervals leave the affected series unavailable. CPU can exceed 100% on a multi-vCPU server. Disk and network figures are rates; multiplying the daily peak by a full day cannot recover volume. Load balancer readings cover open connections, connection and request rates, and inbound and outbound bandwidth. Project inventory changes limit which past resources the current token can resolve. [Server metrics](https://docs.hetzner.cloud/reference/cloud#servers-get-metrics-for-a-server) · [Load balancer metrics](https://docs.hetzner.cloud/reference/cloud#load-balancers-get-metrics-for-a-load-balancer)

## Planned

| Gap | Evidence needed |
| --- | --- |
| Invoice amounts, tax lines, payment, balance and billing history | A separately authorized invoice or itemized consumption source with period, currency and stable document identity. Hetzner directs customers to their invoice and individual consumption record. A later invoice can cover more than one month. [Billing system](https://docs.hetzner.com/general/billing-and-account-management/billing-at-hetzner/billing-system-hetzner/) |
| Account-wide project discovery, project spending thresholds and resource quota ceilings | A documented grant and source returning the actual owner or project entitlement. The Cloud token belongs to one project. Console spending notifications and the API request limit are distinct from purchased capacity. [Billing FAQ](https://docs.hetzner.com/cloud/billing/faq/) |
| Deleted-resource usage, historical price changes and capacity availability | A historical inventory with stable lifetimes, dated price changes or a capacity API. Current list prices and 30 days of operational metrics cannot establish those histories. [Cloud API](https://docs.hetzner.cloud/reference/cloud) |
| Object Storage, Storage Boxes, dedicated servers and Robot | Separate services and access contracts. The configured Cloud token covers the Cloud project routes described above. [Hetzner API documentation](https://docs.hetzner.cloud/) |
