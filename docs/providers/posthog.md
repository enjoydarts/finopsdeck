# PostHog Cloud

A FinOpsDeck connection reads billing for one organization in PostHog Cloud US or EU. PostHog marks the organization billing API as beta and enables it on request. Its response shapes may change during the beta. [PostHog Organizations API](https://posthog.com/docs/api/organizations)

## Connect PostHog

1. Open the Support panel in PostHog and ask the team to enable `organization-billing-api` for the organization. The beta endpoints return HTTP 403 until PostHog enables access. [PostHog Organizations API](https://posthog.com/docs/api/organizations)
2. Copy the organization UUID from **Settings → Organization**. Enter `us` if you use `us.posthog.com` or `eu` if you use `eu.posthog.com`. [Find your PostHog organization ID](https://posthog.com/docs/api/state-dependent-requests)
3. In **Settings → Account → Personal API keys**, create a personal API key with **Billing → Read** (`billing:read`) for the whole organization. The key owner needs full billing access. An organization owner has this access, and an admin has it when owner-only billing is off. [PostHog personal API keys](https://posthog.com/docs/api/personal-api-keys) · [PostHog billing entitlements](https://github.com/PostHog/posthog/blob/master/ee/billing/grants.py)

## Billing data

| Data | Source and scope |
| --- | --- |
| Issued invoice total | Per-invoice `total` in the original currency, with the invoice period and UTC creation date when provided. Includes open, paid, and uncollectible invoices. |
| Invoice amount due and amount paid | Separate `amount_due` and `amount_paid` fields in the invoice's currency. The due amount is the amount stated on the invoice. |
| Current-period spend | Organization totals before and after discounts in USD, with the provider's billing period and latest reported usage date when supplied. |
| Product spend and limits | Provider-reported USD spend, current limit, and next-period limit per product. FinOpsDeck pairs spend with a current cap when the reported organization billing period covers the observation time. A zero cap is a reported cap. A null cap produces no limit reading. |
| Daily and project spend | Provider-reported USD spend for a closed UTC date, at organization and project scope. Project readings use PostHog project IDs. Project names are available through the billing project list. |
| Reported product and add-on usage | The latest dated organization summary, matched with the product catalog, in product units such as requests, rows, recordings and ingested MB. Each product or add-on has its own series. |
| Product and add-on usage limits | An explicit numeric limit in the same meter and billing cycle. A missing or ambiguous limit leaves the quota unavailable. USD spending caps and free allotments have separate meanings. |
| Historical daily usage | A dated measurement for each supported usage type across the whole organization and for each returned project. Each series retains its unit and displays a recorded zero. |

FinOpsDeck uses the explicit organization paths `invoices/`, `spend/`, `limits/`, `projects/`, and `spend/timeseries/` under `/api/organizations/{organization_id}/billing/`. Daily and billing-period spend describe usage reported by PostHog and can change as usage settles. Issued invoice totals are the billed evidence. Invoice records cover the whole organization. Credit balances, credit ledgers, and outstanding-payment reconciliation remain in PostHog. [PostHog Organizations API](https://posthog.com/docs/api/organizations) · [PostHog organization billing implementation](https://github.com/PostHog/posthog/blob/master/ee/api/organization_billing.py)

The snapshot also reads `usage/` and `products/` under the same organization path. The connection shows the usage source status alongside billing. If the usage or catalog read fails, the most recent successful native measurements are retained while other billing sources can refresh. A complete response can retire a previously displayed limit. Billing-period usage uses PostHog's report date and can trail today's activity. FinOpsDeck leaves free-tier remaining usage unavailable because the plan catalog does not date the entitlement. Native usage, unit limits and historical usage remain Experimental pending an authorized comparison with PostHog Cloud. [Usage API](https://posthog.com/docs/api/billing-5#retrieve-billing-usage-summary) · [Products API](https://posthog.com/docs/api/billing-4#list-all-billing-products)

A snapshot reads the previous UTC day and up to four invoice pages of 100 rows. Each requested history day reads its own daily spend and up to eight project series pages of 100 rows. If another page remains at the request limit, FinOpsDeck reports that source as unavailable and discards that source's partial readings. An organization-wide spend read must succeed before FinOpsDeck can publish a daily organization total. A key with narrower access can receive only project readings allowed by PostHog. [PostHog billing timeseries and access checks](https://github.com/PostHog/posthog/blob/master/ee/api/organization_billing.py)

Use **Import history** on the connection to request daily usage and spend for a closed UTC range. FinOpsDeck checks organization-wide access before reading usage by meter or project. Daily usage needs a reported-through date covering the requested day. Project usage reads up to five pages of 200 project-and-meter series per day, with an explicit collection error if the report exceeds that budget. Product and project dashboards show the imported series separately with their measurement units. Billing-period usage and limits continue to show the current cycle. The two Desktop diagnostic series display USD amounts outside spend totals. [Usage timeseries API](https://posthog.com/docs/api/billing-5#retrieve-billing-usage-timeseries) · [Audit and source mappings](../audits/posthog.md)

A void invoice is omitted from the issued-invoice readings. If PostHog returns the void invoice's original currency and invoice period, FinOpsDeck records a zero billed-cost adjustment under the same invoice ID. A void response without those fields leaves any earlier billed record intact. The invoice creation date can differ from the date of issue printed on the invoice. [Invoice fields](https://docs.stripe.com/api/invoices/object)
