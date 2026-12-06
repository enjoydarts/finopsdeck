# DeepSeek API audit

Reviewed December 1, 2026. Status is **Experimental**. The public API documents three authenticated reads used by this adapter. Verification used synthetic HTTP responses, including a ten-page inventory of 10,000 files. Staging had zero connected DeepSeek accounts at review time.

## Authentication and scope

Create a key in the DeepSeek Platform API Keys page. FinOpsDeck sends it as an HTTP bearer credential to `api.deepseek.com`. The same credential can invoke paid inference. The reviewed public documentation describes API keys and provides no billing-only key or delegated OAuth connection for these reads. The wallet belongs to the DeepSeek user, the model list describes offerings visible through the API, and the files list covers the user's visible uploads. The wallet response supplies no account identifier for deduplicating separate connections. [First API call](https://api-docs.deepseek.com/) · [API keys](https://platform.deepseek.com/api_keys) · [Balance schema and authentication](https://api-docs.deepseek.com/api/get-user-balance.md)

## Public API reads

| Source | Fixed GET route | Stored observations |
| --- | --- | --- |
| `deepseek-user-balance` | `/user/balance` | Total available balance, unexpired granted balance and topped-up balance for each returned CNY or USD wallet. The optional `is_available` boolean separately indicates whether the balance is sufficient for API calls. |
| `deepseek-models` | `/models` | Number of listed model IDs, a listing indicator per model, and each supplied context window and maximum output token count. |
| `deepseek-files` | `/files?limit=1000&order=asc` with the preceding page's file ID as `after` | Count and exact bytes of listed files, both for the account and for each represented native purpose. Purpose scopes describe parts of the same account total. |

DeepSeek marks the availability flag, wallet array and individual balance fields as optional. FinOpsDeck retains signed decimal strings and their native currencies. With an explicit balance of zero it stores zero. An omitted amount remains unknown. A wallet category is eligible to replace its prior currency series only when every returned wallet supplies that category. An explicit empty wallet array retires the previous wallet amounts. A false availability flag is independent of the amount values. The total includes grants and top-ups. Users with both kinds of funds spend granted credit first. Top-ups can also be refunded, so wallet changes do not measure account spend. [Balance fields](https://api-docs.deepseek.com/api/get-user-balance.md) · [Deduction rules](https://api-docs.deepseek.com/quick_start/pricing/) · [Refund guidance](https://static.deepseek.com/faq/index.html?lang=en)

DeepSeek requires each model's ID, object type and owner. The model ID supplies the resource identity. The optional context window covers input and output combined, and the output limit caps a single response. Entries without these limits still appear in the model inventory. The adapter retains no display names, owner names or unrelated capabilities. [Model list](https://api-docs.deepseek.com/api/list-models/)

File pagination follows ascending creation time and checks distinct file IDs across pages, cursor boundaries when supplied, required field types and the terminal `has_more` flag. Equal creation times are valid. Up to ten 1,000-row pages cover DeepSeek's documented maximum of 10,000 files per user. The parser accumulates counts and bytes in memory and publishes the totals only after a verified terminal page. File names, individual file identifiers, creation times and content are absent from the resulting observations. The provider includes OCR-purpose uploads after successful parsing. A changing file list has no documented snapshot token, so totals describe a successfully enumerated list during the scan. The public file guide lists a standard 25 GiB storage limit. There is no authenticated remaining-capacity field in the list response. [File list and cursor contract](https://api-docs.deepseek.com/api/list-files/) · [File limits](https://api-docs.deepseek.com/guides/files_api/#limits)

All three sources are current reads. Each observation uses the receipt time of its own successfully completed source. The request budget is twelve GETs per snapshot. The SDK accepts up to 1 MiB of JSON per file-list page. An oversized page leaves the previous storage totals intact. A failed, rate-limited, malformed or incomplete source also leaves its prior measurements intact while validated sibling sources can update. Repeated snapshots can chart balances and technical limits from the first successful collection.

## Financial coverage and history

DeepSeek's platform Usage page provides date and key filters and a ZIP containing two CSV files. Its FAQ identifies the `amount` export as the per-key usage detail. Billing also offers invoice and refund workflows. Automated historical spend, per-key token use and invoice collection remain **Planned**. The public bearer API reference reviewed here does not provide a dated account usage or invoice read, and the FAQ does not specify complete export headers, currency, timestamp semantics or account identity for an authenticated import. No positive or zero FOCUS charge is created from balance differences, advertised prices or model limits. [Platform Usage](https://platform.deepseek.com/usage) · [Official FAQ](https://static.deepseek.com/faq/index.html?lang=en) · [Billing](https://platform.deepseek.com/transactions)

Per-request inference responses can report token usage. Reading an entire account's historical inference traffic would require a separate reporting source. Published model prices vary by model, input cache category and output, and some tools use separate charging units. The public concurrency table describes model-specific account defaults and a request process for higher capacity. Actual account concurrency, usage, remaining requests, recurring free allowances, negotiated prices and reset times remain unverified. The collector performs no inference, sends no paid probe and derives no account allowance or charge from those tables. [Token usage](https://api-docs.deepseek.com/quick_start/token_usage/) · [Rates and deduction rules](https://api-docs.deepseek.com/quick_start/pricing/) · [Concurrency and capacity requests](https://api-docs.deepseek.com/quick_start/rate_limit/)

Public sources were rechecked on December 6, 2026. The FAQ and API docs continue to describe account balance and usage export through separate interfaces. Request usage fields from Chat Completions and Responses describe an individual response. The reviewed sources leave exported amount columns, date boundaries, currency and account identity unverified. [DeepSeek usage FAQ](https://api-docs.deepseek.com/zh-cn/faq/) · [Responses usage](https://api-docs.deepseek.com/guides/responses_api/#response-fields)

## Verification by capability

| Capability | Status | Tested behavior |
| --- | --- | --- |
| Balance | Experimental | Two native currency partitions, omitted amounts, explicit zero, malformed and denied responses. |
| Usage | Experimental | Listed file counts and bytes, including an empty list and the 10,000-file boundary. Inference usage remains Planned. |
| Resources | Experimental | Model listings and per-purpose file aggregates. Repeated rows and incomplete pages withhold the file result. |
| Billing, historical usage, quotas, pricing, native FOCUS | Planned | Dated source and account-specific reporting evidence are needed. |
