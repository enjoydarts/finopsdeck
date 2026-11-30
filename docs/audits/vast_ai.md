# Vast.ai

Audit date: 2026-11-30. Adapter ID: `vast_ai`. [Audit criteria](README.md)

## Status and evidence

| Capability | Status | Evidence |
| --- | --- | --- |
| Prepaid account balance | Experimental | Official API contract, fixture and local Worker ingestion tests. An authorized Vast.ai account and key were unavailable. |
| Usage charges | Planned | The paginated charges API is documented. Pagination and billing data reconciliation remain open. |
| Free allowances, full usage counters, resource inventory and native FOCUS | Unassessed | The account balance endpoint supplies none of these. |

An anonymous GET to the URL in the published example returned HTTP 301 to the same path with a trailing slash. The trailing-slash URL returned HTTP 403 without a credential. The Worker reproduced the no-redirect failure with the original URL and uses the canonical URL for the single allowed-origin request. [Show User](https://docs.vast.ai/api-reference/accounts/show-user)

## API contract

| Field | Contract |
| --- | --- |
| Endpoint | `GET https://console.vast.ai/api/v0/users/current/`. One request with no path inputs, query parameters, request body, or pagination. |
| Auth | `Authorization: Bearer` with a scoped API key for the intended account. The permissions mapping lists Show User under `user_read`. The connection uses an account key and makes no team enumeration request. |
| Response | The JSON object supplies the numeric `balance` field. The adapter discards identifiers and unrelated fields, including email and SSH data. |
| Plan and frequency | The Show User reference gives no plan-specific gate or endpoint-specific quota. The API applies limits per endpoint and identity and may respond with HTTP 429. FinOpsDeck uses one scheduled GET per collection and backs off transient failures. |

[Create and scope an API key](https://docs.vast.ai/guides/reference/api-keys) · [Endpoint permissions](https://docs.vast.ai/api-reference/permissions) · [Rate limits and errors](https://docs.vast.ai/api-reference/rate-limits-and-errors)

## Metrics and financial mapping

`vast_ai.credit_balance` is the most recent signed prepaid balance, stored as a decimal amount in USD. The account endpoint supplies no reporting period, timezone, exchange rate, or currency field. Vast.ai documents the credit balance as a monetary dollar balance and denominates payments in USD. FinOpsDeck records its UTC observation time and uses the latest point for display. An explicit zero remains zero. A missing, null, or invalid balance fails the collection and preserves any earlier value with its original timestamp. [Vast.ai billing guide](https://docs.vast.ai/guides/reference/billing) · [Vast.ai terms](https://vast.ai/terms)

The balance is a stock measure. It creates no FOCUS cost row or inferred spending, and appears in the balances API and provider dashboard after collection. A failed or unconfigured connection has no new balance and generates no expense.

## Failure handling and tests

The SDK keeps requests on one origin, rejects redirects and unsupported pagination, and classifies HTTP 401/403 as unauthorized, 429 as rate limited, and 5xx as upstream errors. The scheduler backs off transient failures. Tests cover the canonical URL, auth header, signed values, explicit zero, missing, null and invalid values, HTTP failures, pagination rejection, and discarding unrelated response data. The local Worker flow exercises form submission, queueing, D1 storage and the dashboard against a simulated upstream. The failed credential produces no balance. [Adapter regression tests](../../packages/providers/test/expansion-cloud-next.test.ts)

## Open findings

- Use an authorized read-scoped account to compare the imported balance with the provider console. Check team context separately.
- Audit `GET /api/v0/charges` with a UTC epoch range and `after_token`. Confirm complete continuation and that nested GPU, storage, and bandwidth rows represent components of parent charges before aggregating. Keep deposits, transfers, and refunds from the invoices endpoint separate from usage charges. Establish currency and FOCUS axes from source evidence before enabling a billed total. [Charges](https://docs.vast.ai/api-reference/billing/show-charges) · [Invoices and transactions](https://docs.vast.ai/api-reference/billing/show-invoices)
