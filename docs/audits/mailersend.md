# MailerSend provider audit

Reviewed on 2026-12-01 using official API examples and synthetic responses. Staging had zero MailerSend connections. Live entitlement, response size and custom token behavior remain unverified.

## Access and inventory

Create a token in Developer Tools → API tokens. Choose Custom access with Analytics read permission for daily reports and Domains read permission for domain discovery. MailerSend says a token created from a domain can access multiple domains. The account and daily request quota endpoints document Bearer authentication without a separate named billing scope. The connector observes each endpoint’s permission independently. It retains opaque domain IDs. Names, email addresses, message contents, tracking HTML, recipients and labels are excluded from storage. [Managing API tokens](https://www.mailersend.com/help/managing-api-tokens) · [Token scopes](https://developers.mailersend.com/api/v1/account/tokens)

| Source | Scope and readings |
| --- | --- |
| `mailersend-api-quota` | GET /v1/api-quota. Native shared daily API and SMTP request limit, remaining and used. Usage equals limit minus remaining. The endpoint itself is exempt from the quota. The reset must equal midnight UTC following the receipt day. |
| `mailersend-account` | GET /v1/account. Account status, recognized plan, effective email/SMS/WhatsApp allowance and usage, plan resource slots, activity data retention, rate limits and purchased add-ons. |
| `mailersend-daily-analytics` | GET /v1/analytics/date without domain or recipient filters. Each of the 15 requested events has a separate account-wide series. |
| `mailersend-domains` | GET /v1/domains without a verified-only filter. Domain ID, verified and sending-paused flags, messages outside the queue and reported status counts when present. The provider supplies no period for domain_stats. |
| `domain/<id>/mailersend-domain-analytics` | GET /v1/analytics/date scoped by a validated domain ID. Its event series overlaps the account-wide series. Domains and account events are presented separately. |

[Daily API quota](https://developers.mailersend.com/guides/checking-api-quota) · [Account fields](https://developers.mailersend.com/api/v1/account/account) · [Email analytics](https://developers.mailersend.com/api/v1/email/analytics) · [Domains](https://developers.mailersend.com/api/v1/email/domains)

## Plan and quota semantics

For approved accounts, sent and forwarded inbound emails both consume the in-force email limit. Pending accounts’ send count is lifetime. Inbound email remains a current-cycle count. For rejected or suspended accounts, the API does not identify previous approval, so lifetime and current-cycle outbound counts remain unknown. SMS reports sent and received in its current usage cycle. WhatsApp uses its purchased add-on cycle and reports sent messages. An explicit null WhatsApp add-on provides no allowance. The account response gives no cycle dates or money values. Each channel’s observed allowance and usage retain their native scope. [Account API](https://developers.mailersend.com/api/v1/account/account)

The resource quotas are domains, users, the reserved free Accountant seat, templates, SMTP users, API tokens and webhooks. Pending invites and paused tokens count. An eligible free Accountant seat is tracked separately from regular user seats. Purchased domain slots are already included in the domains allowance. The connector records purchased phone numbers, extra domain slots, retention days and dedicated IPs as separate quantities. Effective retention and purchased retention each use days. The four API rate classes use requests per minute. Activity and emails share one rate class. A native limit of -1 means unlimited, an explicit zero means zero and a missing field stays unknown. [Account API](https://developers.mailersend.com/api/v1/account/account) · [Limits and daily request quotas](https://developers.mailersend.com/general)

The approved Free plan advertises 500 emails per 30-day usage period and 100 per day. Sandbox, Free and Professional trial accounts cannot buy excess sending through automatic overage. Eligible paid plans can incur metered charges after their included allowance, subject to the customer’s billing limit. These published terms do not identify the customer’s cycle start, current balance, agreed unit price, currency or invoiced amount. Email verification credits and optional auto-purchase have a separate balance visible in the dashboard. The account response does not return that balance. Invoices can be downloaded from Plan and billing. No reviewed read-only API supplied paid invoices, cash, tax or a FOCUS cost amount. The email verification API also documents a GET action that initiates verification and spends credits; the connector uses only its four allowlisted read paths. [Plans and limits](https://www.mailersend.com/help/plans-features-and-limits) · [Billing limits](https://www.mailersend.com/help/how-to-set-a-billing-limit) · [Plan add-ons](https://www.mailersend.com/help/plan-add-ons) · [Invoices](https://www.mailersend.com/help/how-to-change-your-payment-method) · [Email verification API](https://developers.mailersend.com/api/v1/verification/email)

## Daily evidence and bounds

The analytics endpoint rounds its bounds to UTC dates. Each read requests midnight through 23:59:59 of one closed UTC day. The response must echo those exact epoch seconds, daily grouping, one row at the requested midnight, and an integer for every requested event, including zero. Quoted epoch seconds match the published example. Quoted event counts, absent rows, missing events, duplicate JSON keys and partial responses withhold that report. The API documents up to six months, with date_from no more than 183 days in the past. Backfills require the selected midnight to be within that limit. Activity-log retention on the account can be shorter. Opens, unique opens, deliveries, bounces and other delivery states overlap and cannot be summed to estimate paid sends. [Daily analytics](https://developers.mailersend.com/api/v1/email/analytics) · [Account data retention](https://developers.mailersend.com/api/v1/account/account)

The direct SDK uses a maximum of six requests for the first snapshot page, including three account sources, one domain list and up to two per-domain analytics requests. Worker inventory reads ten IDs per page with native total, page, range and links validated. Continuation locks the original total. The numeric page is placed on the fixed API origin. URLs in the response are checked as metadata, including the older domain URL in the published example, and are never fetched. A successful final page certifies the domain family for cleanup. The Worker rejects repeated IDs across persisted pages. When the direct SDK processes a page in two-domain batches, it checks that the same domain IDs remain on the page. Historical account and per-domain reports use the same selected day, with current discovery supplying domain membership. Domains deleted before discovery require another source. [Domain list contract](https://developers.mailersend.com/api/v1/email/domains)

The retired count-valued retention and request/minute measures have dedicated day and request-rate replacements. The purchased-retention quantity now uses days, while the other purchased add-ons remain counts. A failed source retains its prior readings. A complete account snapshot can replace a former finite cap with unlimited or remove the readings for a discontinued WhatsApp add-on. [Account API](https://developers.mailersend.com/api/v1/account/account)


## Capability evidence

| Capability | Level |
| --- | --- |
| Account allowance and usage by channel, resource limits, request quotas and purchased add-on quantities | Experimental |
| Domain inventory and account-level and per-domain closed UTC day analytics | Experimental |
| Invoiced cost, contract pricing, verification credit balance, and native FOCUS billing | Planned |

Migration 0044 preserves the old rate and retention observations with their original labels and units in an archive. The existing recorded daily usage remains usage. No currency, monetary zero or FOCUS cost is created. A supported invoice source would need authoritative values, currency and source periods before it could feed BilledCost.
