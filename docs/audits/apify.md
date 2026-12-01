# Apify provider audit

Reviewed 2026-12-01. **Experimental.** Fixtures exercise account limits, service usage, tiered pricing and an optional plan profile. Authorized live reconciliation is pending. [Monthly usage](https://docs.apify.com/api/v2/users-me-usage-monthly-get) · [Account limits](https://docs.apify.com/api/v2/users-me-limits-get) · [Synthetic tests](../../packages/providers/test/apify.test.ts)

## Account and access

Select the account or organisation in Apify Console → Settings → API & Integrations. Create a dedicated personal token for that context. The collector sends it in the HTTP Authorization header to `https://api.apify.com`. A personal token created in organisation context inherits the member’s permissions there. An organisation token can carry full organisation access. The reviewed `/me` routes require access to the selected account’s reports and can deny a request with HTTP 403. Apify documents no dedicated read-only billing scope for these routes. The separate by-ID routes only allow the account or organisation associated with the token and explicitly disallow tokens with limited permissions. The collector uses no user-ID query, token in the URL, changes to account limits, or cross-account discovery. [Token scope and organisation tokens](https://docs.apify.com/integrations/api) · [Authentication](https://docs.apify.com/api/v2) · [By-ID usage](https://docs.apify.com/api/v2/users-usage-monthly-get)

## Reports

| GET route | Query and scope | Observations |
| --- | --- | --- |
| `/v2/users/me/limits` | No parameters. One account, at collection time. | The current usage cycle and 12 pairs from `current` and `limits`. The collector also records the configured `dataRetentionDays`. |
| `/v2/users/me/usage/monthly` | `date=YYYY-MM-DD` selects the provider usage cycle containing that date. No service or Actor filters and no pagination. | The selected day’s account usage credits and service breakdown. Snapshots also retain that returned cycle's aggregate before and after volume discounts, service figures, and price tiers. |
| `/v2/users/me` | Optional current account profile, with no query parameters. | An enabled plan can supply its monthly base price, included monthly USD usage credits, and usage discount percent. Profile fields such as email, name, proxy password and account ID are discarded. |

[Account limits schema](https://docs.apify.com/api/v2/users-me-limits-get) · [Usage schema](https://docs.apify.com/api/v2/users-me-usage-monthly-get) · [Private profile schema](https://docs.apify.com/api/v2/users-me-get) · [Public OpenAPI](https://docs.apify.com/api/openapi.json)

The monthly used amount from the limits report is a running snapshot inside `monthlyUsageCycle`. A snapshot selects yesterday's usage report even when a new account cycle just started. The returned cycle totals can therefore cover a different cycle than today’s current limits. Both sources retain their own dates. The schema examples start at UTC midnight and end on the final day at 23:59:59.999 UTC. The collector translates that final millisecond to the exclusive midnight boundary. It accepts an already exclusive midnight without shifting it. The full requested UTC day must fit inside the returned cycle. Snapshot limits must contain the observation time. Out-of-cycle, duplicate, and non-midnight daily labels invalidate the usage response. [Usage schema and date filter](https://docs.apify.com/api/v2/users-me-usage-monthly-get) · [Current usage cycle](https://docs.apify.com/api/v2/users-me-limits-get)

Daily history requests a single cycle report and emits only the selected day's values. An absent day yields no observations. An explicit zero from the report is preserved. No invoice, price or current limits are replayed into a historical date, and a monthly total is never repeated for each retrieved day. The reviewed API does not specify a minimum available history or guarantee that data is final immediately at midnight. The Console documents its historical chart in calendar months even when subscription cycles shift. Compare matching dates or the API's returned cycle when reconciling. [Monthly usage](https://docs.apify.com/api/v2/users-me-usage-monthly-get) · [Console historical usage and invoices](https://docs.apify.com/account/billing)

## Amounts, quantities and limits

The account day’s `totalUsageCreditsUsd` is the FinOpsDeck reported-spend series. The explicit `Usd` field suffix establishes USD. The rate's provider unit and the per-service amounts remain independent. The monthly report has distinct gross and volume-discounted usage-credit fields. The daily total has no documented before/after-discount qualifier. None of these monetary usage fields give the final invoice amount. Plan credits and subscription discounts can change what a customer pays, and invoices can be issued early for overage. Unused included usage can expire. No prepaid cash balance, invoice total, or spend forecast is inferred. [Usage fields](https://docs.apify.com/api/v2/users-me-usage-monthly-get) · [Credits, discounts and overage](https://docs.apify.com/account/billing)

For both the selected day and cycle, service maps can supply quantity, base amount, base price per unit, and amount after volume discounts. Percent discounts, quantity thresholds, tier quantities, unit prices and tier amounts retain separate fields under the corresponding service and threshold. Missing prices and quantities supply no metric. FinOpsDeck never substitutes a base price for a discounted price or multiplies a rounded rate by a quantity to manufacture spend. The charge for one tier overlaps the service, cycle and daily views. [UsageItem and price-tier fields](https://docs.apify.com/api/v2/users-me-usage-monthly-get)

Service keys identify billing categories rather than deployed Actors or projects. The collector stores escaped service keys and threshold values as dimensions. It preserves Apify compute units, GB of external, internal or residential proxy transfer, SERP requests, and counts of the documented storage read/write/list operations when those service keys are present. Unknown service keys retain their native quantity and service name with a generic units label. No conversion or cross-service addition is performed. A compute unit represents one GB of memory running for an hour on the platform. [Apify service names and native units](https://docs.apify.com/api/client/js/reference/interface/ActorRunUsage) · [Compute unit definition](https://docs.apify.com/glossary)

| Limit window | Customer-specific measurements from the limits API |
| --- | --- |
| Usage cycle | USD platform consumption and hard spending cap, Actor compute units, external transfer in GB, proxy SERP requests, residential proxy traffic in GB, and Unblocker units. |
| Current | Actor memory in GB, Actor count, task count, active jobs and maximum concurrent jobs, team seats, and schedules. |
| Retention policy | Days to retain applicable Actor runs and unnamed storage. This setting does not establish usage-report retention. |

Used values and limits can be observed independently. Quota-window pairing requires the same sample, scope, unit and period. A missing number yields no measurement or computed allowance. A reported zero is a finite zero. No unlimited sentinel is documented on these response schemas. The monthly hard spending limit includes any allowed overage beyond prepaid usage. Included usage from the optional plan is a monthly entitlement, and its base price is the advertised price for that account. Neither field proves cash is available or an invoice is due. [Account limits](https://docs.apify.com/api/v2/users-me-limits-get) · [Meaning of spending and retention limits](https://docs.apify.com/api/v2/users-me-limits-put) · [Plan schema](https://docs.apify.com/api/v2/users-me-get)

## FOCUS 1.4 and capability evidence

| Capability | Evidence level | Scope |
| --- | --- | --- |
| Billing | Experimental | Provider-reported USD usage credits for complete account days. Current, cycle and service figures are separate views. |
| Usage | Experimental | Current limits meters and daily or cycle service quantities keyed by native service name. |
| Quotas | Experimental | Account limits for the active usage cycle and instantaneous stocks. |
| Historical usage | Experimental | A queried closed UTC day inside its provider-selected usage cycle. |
| Pricing | Experimental | Optional enabled-plan figures and recorded base and tier unit prices on usage reports. |
| Resource inventory | Planned | Account service categories provide no inventory of Actors or projects. |
| Balance | Planned | The selected endpoints supply no spendable prepaid wallet balance. |
| Native FOCUS | Planned | The input is Apify's JSON API. |

The internal daily ledger records the source, collection time, USD as `BillingCurrency`, and the selected UTC interval as `ChargePeriodStart` and `ChargePeriodEnd`. A reported usage-credit subtotal maps to FinOpsDeck's `reportedCost`. The ledger leaves `BilledCost`, `EffectiveCost`, `ContractedCost`, `ListCost`, invoice identifiers, invoice billing periods and native input version unset. The two billing reports contain no stable billing-account ID. The separate optional profile identifies an account but is independent of the dated report. The collector keeps financial records scoped to the connection. [Apify monthly usage measurements](https://docs.apify.com/api/v2/users-me-usage-monthly-get) · [FOCUS 1.4 Billed Cost](https://focus.finops.org/docs/specification/v1-4/columns/cost-and-usage/billed-cost/) · [FOCUS 1.4 Cost and Usage](https://focus.finops.org/docs/specification/v1-4/datasets/cost-and-usage/)

## Rate limits, failures and reconciliation

The integration requires at most three requests per snapshot and one per imported day. Each response is capped at 256 KiB with an eight-second deadline. Apify sets a global authenticated limit of 250,000 requests per minute per user and a default resource limit of 60 requests per second. An endpoint can advertise its applicable limit in `X-RateLimit-Limit`. HTTP 429 signals rate limiting. The provider recommends exponential backoff. The collector tracks throttle, timeout, unauthorized, and malformed responses independently and omits provider error text. A denied optional profile leaves the other reports usable. No per-call fee for these account-report endpoints is specified in their references. [API rate limits, authentication and errors](https://docs.apify.com/api/v2) · [Account limits operation](https://raw.githubusercontent.com/apify/apify-docs/master/apify-api/openapi/paths/users/users@me@limits.yaml)

For an authorized reconciliation, select the same personal or organisation account, compare current usage and its cap in Billing → Limits, and check the previous UTC day and returned cycle's totals in Billing → Historical usage. Compare service quantities and price tiers for one service with volume discounts, and compare plan fields with the account’s Subscription page. Use Billing → Invoices to identify subscription, credit and overage differences. A real account was unavailable for this audit. [Console billing views](https://docs.apify.com/account/billing)
