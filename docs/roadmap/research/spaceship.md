# Spaceship

**Planned for domain inventory, expiration and current renewal quotes. Historical charges and account balance remain unverified.** Public specifications reviewed 2026-12-02. No registrar account was accessed and no quote or order was requested.

## What a connection could report

Use the public registrar API at `https://spaceship.dev/api/v1`. The two proposed GET operations accept `X-API-Key` and `X-API-Secret` with the single `domains:read` permission. Keep results scoped to the account connection. The reviewed list response does not establish a durable billing-account ID for merging connections. Purchasing, renewing, transferring, reading transfer codes and viewing registrant contact details are outside these reads. [Spaceship API, authentication and domain operations](https://docs.spaceship.dev/)

| Read | Interpretation |
| --- | --- |
| `GET /domains` | A snapshot of domains the account can see. Use the canonical ASCII domain name as identity, with the Unicode name for display. Preserve registration and expiration timestamps, lifecycle status, premium status and auto-renew setting. Expiration is a scheduling date. A successful payment requires separate evidence. [Domain list schema](https://docs.spaceship.dev/) |
| `GET /domains/{domain}/pricing` | A current quote for the ASCII domain. For renewal, read the exact matching `prices.renew[]` term and retain its period value/unit plus `priceInDefaultCurrency.finalPrice.amount` and `currency` as exact money. Preserve observation time and price class. Automatic promotions can apply, while promo codes are excluded and some promotions are quota-limited. Missing renewal terms remain unavailable. [Per-domain pricing](https://docs.spaceship.dev/) |

The reviewed sources do not document a general account invoice, payment or refund ledger, free allowance, credit-balance API or FOCUS export. The official MCP catalog describes registration receipts tied to an individual operation. Those receipts cannot establish complete historical account expenses. Historical inventory and quote series would begin at first observation. No per-read charge or paid-plan requirement was specified in the reviewed REST reference. Eligibility and any account terms need confirmation. [API reference](https://docs.spaceship.dev/) · [Spaceship MCP tools](https://www.spaceship.com/knowledgebase/spaceship-mcp/)

## Collection and acceptance

List domains using `take` (1–100) and `skip` in stable name order. Check the returned total and deduplicate canonical names across pages. Reconcile removals only after a complete, consistent traversal. The list limit is 300 requests per user per 300 seconds. Pricing adds per-domain and shared user limits, including five requests per domain per 300 seconds. Cache quotes by domain, term and observation, respect 429 timing and bound retries on transient failures. Reads require no POST or checkout. [Limits and response schemas](https://docs.spaceship.dev/)

Fixtures should include overlapping mutable pages, a renamed display form for the same internationalized domain, disabled auto-renew, multiple renewal terms, separate currencies, premium promotions, missing terms, a rate-limited final page and a quote changed after collection. Keep quotes out of billed totals. Verify the minimum grant, sample inventory and quoted term against a consented account before promoting either capability.
