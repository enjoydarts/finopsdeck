# Atlas Cloud provider audit

Reviewed December 1, 2026 against Atlas Cloud’s Billing Public API and the OpenAPI definitions embedded in its billing operation pages. Verification used synthetic account responses. Production account reconciliation, historical retention and plan-specific availability remain unverified. [Billing Public API](https://www.atlascloud.ai/docs/public-api) · [Audit criteria](README.md)

| Capability | Stage | Evidence and coverage |
| --- | --- | --- |
| Billing | Experimental | One complete, ungrouped account model cost per closed UTC day in USD. Model and public API-key breakdowns describe the same usage. |
| Usage and historical usage | Experimental | Independent daily account and model/key reports with model requests, token counts, generated images and video seconds. |
| Balance | Experimental | Current available, cash, promotional, subscription and frozen funds. Four USD readings describe the enterprise credit line. |
| Resources | Experimental | Models and public API keys observed in billing reports. Idle and deleted resources have no guaranteed inventory coverage. |
| Quotas and free allowances | Planned | Enterprise overdraft capacity is borrowing capacity. The billing reports provide no renewable quota window, Coding Plan limits or per-project budgets. |
| Pricing | Planned | The account reports contain amounts and quantities. The separate model cost-estimate operation needs a concrete model request and its parameters. |
| Invoices and native FOCUS | Planned | No invoice, settlement document or native FOCUS dataset is exposed by these reads. |

## Account and permissions

All reads use an Atlas model API key (`apikey-…`) as `Authorization: Bearer`. A personal account owner can read their billing. In a Team, use an Account Admin or Finance role with account balance read and account-wide model billing read. A model key can also execute metered requests. The public `ak_…` identifier identifies a key in grouped data. Team Owner-issued `mgmt-…` keys use a separate Management API for projects, budgets, key allowances and provisioning. Some environments enable scoped OAuth for billing, while this connector uses the model-key flow. [Billing authentication](https://www.atlascloud.ai/docs/public-api) · [API keys](https://www.atlascloud.ai/docs/api-keys) · [Team management](https://www.atlascloud.ai/docs/management-api-keys)

The balance identifies its account. The daily lists return the visibility scope and a request ID. FinOpsDeck attaches the billing account identity to daily cost when a balance read in the same authenticated collection validates the identity. A history import uses the balance only to identify the account. History remains connection-scoped if that read is unavailable. The collector discards account and key names, redacted key fragments and request IDs. [Balance response](https://www.atlascloud.ai/docs/public-api/balance) · [Cost response](https://www.atlascloud.ai/docs/public-api/model-costs)

## Sources and time coverage

All five sources use GET under `https://api.atlascloud.ai/public/v1`.

| Source | Resource and query | Result |
| --- | --- | --- |
| `atlas-balance` | `/balance` | A current `scope=account` snapshot. |
| `atlas-account-costs` | `/model-costs`, `scope=account`, no grouping or filters | One account daily model cost. |
| `atlas-account-usage` | `/model-usage`, `scope=account`, no grouping or filters | Explicit account-level native quantities. |
| `atlas-model-key-costs` | `/model-costs`, `scope=account`, `group_by[]=model&group_by[]=api_key` | Detailed USD costs keyed by the model, public key or no-key attribution, and optional reported source. |
| `atlas-model-key-usage` | `/model-usage`, same account scope and repeated grouping parameters | Native quantities by the same billing dimensions. |

Each daily request supplies inclusive `start_date` and exclusive `end_date`, bounding exactly one UTC day. The default API visibility is `self`. Every page must affirm `scope=account`. The bucket date, `start_at`, `end_at` and `covered_until` must match the requested day exactly, and `partial` must be false. A trailing fractional nanosecond cannot masquerade as midnight. An empty list or empty results produces no observations. Only a provider-supplied zero represents zero. Atlas documents a maximum 180-day query span. It provides no oldest-date guarantee or promise of zero-filled days for billing history. Media and prediction-record retention operate separately. [Billing queries](https://www.atlascloud.ai/docs/public-api) · [Usage schema](https://www.atlascloud.ai/docs/public-api/model-usage) · [Media retention](https://www.atlascloud.ai/docs/data-retention)

## Money, funding and units

The OpenAPI `Money` type carries the literal currency `usd` and a string with exactly six fractional digits. FinOpsDeck validates both and retains the amount as an exact decimal in USD, including the sign. The current snapshot separates available balance, cash from top-ups, promotional bonus credits, subscription credits and frozen funds. Atlas settles usage first against subscription credits, then cash, then promotional credits. Frozen funds can include holds on unfinished tasks. The connector keeps each value independent. Purchased and promotional grants can have separate expiry policies, and a balance snapshot supplies no individual grant expiry. [Balance schema](https://www.atlascloud.ai/docs/public-api/balance) · [Credits and expiry](https://www.atlascloud.ai/docs/billing/credits) · [Billing mechanics](https://www.atlascloud.ai/docs/billing/model-billing)

`credit_grant` reports a status and four USD amounts covering the granted credit line, amount used, remaining overdraft capacity and amount overdrawn. These financial gauges preserve explicit zeros. The open status string and absence of a reset or period prevent a verified free-tier or renewable-allowance mapping. The account-funded balance and the separately purchased Coding Plan cover different usage. Atlas bills its platform on a pay-as-you-go basis with account-specific discounts. [Enterprise credit line and Coding Plan](https://www.atlascloud.ai/docs/billing/credits) · [Billing overview](https://www.atlascloud.ai/docs/billing)

`usage.requests` counts requests. When the token family is present, `input`, `output`, `total`, `cache_creation`, `cache_creation_1h`, `cache_read`, `input_image` and `output_image` count tokens. Image-token counters differ from `images.count`, which counts generated images. `video.seconds` counts seconds. A null token, image or video family remains absent. Counts use exact nonnegative 64-bit integer values. Aggregate tokens, cache categories, and model/key drilldowns may overlap. Account and detail metrics remain distinct. [Usage response schema](https://www.atlascloud.ai/docs/public-api/model-usage)

A grouped result identifies the public model and includes its type, a public key or explicit null, and an optional source. Source examples include `api_key`, `console` and `website`. Separate no-key rows stay distinct when the provider supplies a source. A null key without an explicit source preserves unattributed origin. No project or owner is inferred. [Group parameters and definitions](https://www.atlascloud.ai/docs/public-api/model-costs)

## Completeness, errors and FOCUS 1.4

The service paginates grouped rows with a default limit of 100, configurable from 1 to 1,000. A nonterminal `has_more` must carry an opaque `next_page`; subsequent requests carry it as `page` and preserve all other query parameters. The adapter waits for `has_more=false` with `next_page=null` before publishing the report. Duplicate groups, invalid cursors, disallowed grouping on an account result, a repeated cursor, HTTP 206, or a continuation beyond the third grouped page discard that source. Each scheduled collection can use nine GETs across the five sources. HTTP 400 indicates invalid query inputs, 401 invalid credentials, 403 insufficient access, 429 rate limiting with possible `Retry-After`, and 500 upstream failure. The billing API publishes no numeric fixed per-endpoint rate or per-read charge. [Parameters and errors](https://www.atlascloud.ai/docs/public-api) · [Platform limits](https://www.atlascloud.ai/docs/errors)

The only normalized spend is the USD amount in the direct account `model_cost.result`, recorded as `atlas_cloud.daily_model_cost` over the closed UTC charge period. Each grouped amount is detail only. Funding balances, overdraft, and request or media quantities never contribute to the financial total. The source does not establish invoice reconciliation, a billing period, list or contracted cost, taxes, commitment treatment, BilledCost or EffectiveCost. The normalized record retains the reported amount, currency, charge period and available account identity. [Model costs](https://www.atlascloud.ai/docs/public-api/model-costs) · [FOCUS 1.4 columns](https://focus.finops.org/docs/specification/v1-4/columns/) · [Regression tests](../../packages/providers/test/atlas-cloud.test.ts)
