# Twilio Segment

**Experimental.** FinOpsDeck reads usage from the workspace associated with one regional Segment Public API token. The collector was tested against synthetic responses. There were zero connected staging workspaces at audit time.

## Authorization

A Workspace Owner on a Team or Business plan creates a token under **Settings → Workspace settings → Access Management → Tokens**. Choose the least privileged Member or Owner grant that can read the required reports. The token can have broader permissions than these six GET requests. Select the workspace’s US host `api.segmentapis.com` or EU host `eu1.api.segmentapis.com`. Segment documents a separate machine-to-machine OAuth flow for sending data to a Source. A delegated browser grant for reading these workspace reports remains Planned. [Public API and token roles](https://www.twilio.com/docs/segment/api/public-api) · [Tracking API OAuth](https://www.twilio.com/docs/segment/connections/oauth)

## Usage and history

| Report | Scope | Measurements |
| --- | --- | --- |
| `/usage/api-calls/daily` and `/usage/api-calls/sources/daily` | Workspace and individual source | API calls accumulated in the usage month as of Segment’s daily snapshot |
| `/usage/mtu/daily` and `/usage/mtu/sources/daily` | Workspace and individual source | Identified, never-identified, anonymous, and subsequently identified anonymous users, plus monthly tracked users |
| `/events/volume` | Workspace and individual source through `groupBy=source` | Valid events received after Segment validation within one closed UTC day |

The four monthly endpoints take the start of the usage month. FinOpsDeck selects the provider timestamp for the requested UTC date. MTU snapshots also carry native billing-cycle start and end instants in Unix seconds. API call responses supply the snapshot timestamp alone. Each historical gauge stands on its own. For example, daily cumulative counts of 50 and 82 describe a month-to-date value of 82 at the second snapshot. [API calls](https://docs.segmentapis.com/tag/API-Calls/) · [Monthly tracked users](https://docs.segmentapis.com/tag/Monthly-Tracked-Users/)

The MTU total adds identified and never-identified users within each returned scope. The anonymous counters describe overlapping populations. Segment deduplicates users across sources at workspace level. Adding source-level MTUs can count the same user multiple times. The billing UI documents a five-period lookback and a twelve-month overview. API history coverage depends on what the requested report returns. [MTUs, throughput and billing](https://www.twilio.com/docs/segment/guides/usage-and-billing/mtus-and-throughput)

Event queries request midnight UTC through the following midnight, exclusive. Each series must echo the requested day, scope and grouping, and the returned total must match the count in its single daily bucket. The latest closed day is available for collection at midnight. Segment recommends allowing one minute for ingestion latency. A subsequent read can revise the value. Source-level output retains only the opaque source ID and numeric measures. [Event volume](https://docs.segmentapis.com/tag/Events/)

## Coverage and limits

Each collection issues six initial requests. Each source report may read up to three pages of 1,000 entries, giving a maximum of 12 requests. The adapter follows opaque cursors and checks for loops, duplicate source/date pairs and contradictory totals. The source report is withheld if it exceeds this bound. Independent workspace reports remain available. An explicitly reported zero is retained. An empty report contributes no value. Event volume is limited to 60 requests per minute. Other rate limits depend on the endpoint, token and IP. [Pagination](https://docs.segmentapis.com/tag/Pagination/) · [Rate limits](https://docs.segmentapis.com/tag/Rate-Limits/) · [Events](https://docs.segmentapis.com/tag/Events/)

**Planned.** Account charges, invoices, payment status, currency, contract allowances and overage prices require a documented billing API. Segment documents them in its workspace billing UI. Calculating throughput also requires ingested object volume and the plan’s MTU allowance. The published usage responses provide neither input. [Usage and billing](https://www.twilio.com/docs/segment/guides/usage-and-billing/mtus-and-throughput)

**Planned.** Delivery Overview requires an explicit source and, for destination reports, a destination. Its streaming reports exclude storage destinations and Reverse ETL. Warehouse sync history is scoped to a warehouse. The Functions API exposes function configurations, versions and code but offers no workspace-wide billed runtime series. These surfaces require separate attribution before they can contribute additional FinOps metrics. [Delivery Overview](https://docs.segmentapis.com/tag/Delivery-Overview/) · [Warehouses](https://docs.segmentapis.com/tag/Warehouses/) · [Functions](https://docs.segmentapis.com/tag/Functions/)
