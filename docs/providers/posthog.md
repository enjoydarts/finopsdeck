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

FinOpsDeck uses the explicit organization paths `invoices/`, `spend/`, `limits/`, `projects/`, and `spend/timeseries/` under `/api/organizations/{organization_id}/billing/`. Daily and billing-period spend describe usage reported by PostHog and can change as usage settles. Issued invoice totals are the billed evidence. Invoice records cover the whole organization. Credit balances, credit ledgers, and outstanding-payment reconciliation remain in PostHog. [PostHog Organizations API](https://posthog.com/docs/api/organizations) · [PostHog organization billing implementation](https://github.com/PostHog/posthog/blob/master/ee/api/organization_billing.py)

A snapshot reads the previous UTC day and up to four invoice pages of 100 rows. Each requested history day reads its own daily spend and up to eight project series pages of 100 rows. If another page remains at the request limit, FinOpsDeck reports that source as unavailable and discards that source's partial readings. An organization-wide spend read must succeed before FinOpsDeck can publish a daily organization total. A key with narrower access can receive only project readings allowed by PostHog. [PostHog billing timeseries and access checks](https://github.com/PostHog/posthog/blob/master/ee/api/organization_billing.py)

A void invoice is omitted from the issued-invoice readings. If PostHog returns the void invoice's original currency and invoice period, FinOpsDeck records a zero billed-cost adjustment under the same invoice ID. A void response without those fields leaves any earlier billed record intact. The invoice creation date can differ from the date of issue printed on the invoice. [Invoice fields](https://docs.stripe.com/api/invoices/object)
