# Provider audits

The audit queue covers existing adapters in batches of up to three. The number of registered services measures catalog breadth. Use each audit for collection scope, test evidence, and unresolved risks.

<!-- provider-coverage:start -->
## Registry coverage

The registry contains 100 external providers and 2,247 metric definitions. Provider-level verification summaries include 0 Planned, 96 Experimental, 4 Beta, 0 Verified.

Each row counts providers by declared capability and evidence level. An unspecified level has no stage recorded.

| Capability | Supported | Planned | Experimental | Beta | Verified | Unspecified |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Billing | 49 | 51 | 46 | 3 | 0 | 0 |
| Usage | 88 | 3 | 84 | 4 | 0 | 9 |
| Quotas | 62 | 25 | 59 | 3 | 0 | 13 |
| Resources | 79 | 5 | 76 | 3 | 0 | 16 |
| Balance | 49 | 33 | 49 | 0 | 0 | 18 |
| Historical import | 77 | 19 | 74 | 3 | 0 | 4 |
| Pricing | 16 | 54 | 16 | 0 | 0 | 30 |
| Native FOCUS input | 2 | 77 | 2 | 0 | 0 | 21 |

16 of 16 live evidence entries have an unknown plan. Consult the [provider matrix](../provider-matrix.md) and individual audits for documented access and plan conditions.

Regenerate these counts with `node scripts/provider-coverage.mjs`.
<!-- provider-coverage:end -->

## Verification levels

| Level | Required evidence |
| --- | --- |
| Planned | The adapter or capability is unimplemented. |
| Experimental | The implementation uses the official contract, with tests using synthetic API responses. This is the maximum level when authorized credentials are unavailable. |
| Beta | An authorized real collection verifies a documented subset of the capability. The audit lists the observed account scope and identifies untested cases. |
| Verified | An authorized real collection verifies the declared capability within the documented target scope, including comparison with the original provider data. The audit records the date, scope, and applicable plan. |

The provider status summarizes the available evidence. The capability status is the authority for the individual feature. Catalog registration, HTTP reachability, synthetic API output, and a rendered chart each demonstrate different parts of the workflow. An anonymous HTTP response establishes route behavior. Application tests establish behavior for their inputs. A live result applies to the observed account, permissions, plan, and reporting scope.

## Batch review

For each provider, record official API references, endpoint and auth, exact input and output, service scope, currency and units, reporting clock and windows, plan limits, paging, rate limits, errors, and FOCUS handling. Compare the collected amount with the displayed data. Require normal, failure, and boundary tests, including explicit zero and missing cases. Keep credentials, identifiable account values, and production payloads out of test and audit artifacts. Review the diff, run tests and static analysis, and record unresolved constraints before turning to the next batch.

Start with erroneous billed amounts and double counting, then issues that prevent collection, then verified gaps in billing, usage, and allowances. Prefer the actual behavior of a bounded documented report over a synthetic total assembled from incomplete or ambiguous sources.

| Batch | Provider | Findings and evidence |
| --- | --- | --- |
| 1 | Cloudflare | [Audit](cloudflare.md) |
| 1 | Upstash Redis | [Audit](upstash.md) |
| 1 | Vast.ai | [Audit](vast_ai.md) |
| 2 | Anthropic | [Audit](anthropic.md) |
| 2 | OpenAI | [Audit](openai.md) |
| 2 | Neon | [Audit](neon.md) |
| 3 | Vercel | [Audit](vercel.md) |
| 3 | AWS | [Audit](aws.md) |
| 3 | Datadog | [Audit](datadog.md) |
| 4 | Oracle Cloud Infrastructure | [Audit](oci.md) |
| 4 | MongoDB Atlas | [Audit](mongodb-atlas.md) |
| 4 | PostHog | [Audit](posthog.md) |
| 5 | Aiven | [Audit](aiven.md) |
| 5 | ClickHouse Cloud | [Audit](clickhouse-cloud.md) |
| 5 | Elastic Cloud | [Audit](elastic-cloud.md) |
| 6 | OpenRouter | [Audit](openrouter.md) |
| 6 | GitHub | [Audit](github.md) |
| 6 | DigitalOcean | [Audit](digitalocean.md) |
| 7 | Scaleway | [Audit](scaleway.md) |
| 7 | Grafana Cloud | [Audit](grafana.md) |
| 7 | Qdrant Cloud | [Audit](qdrant.md) |
| 8 | Akamai Linode | [Audit](linode.md) |
| 8 | Fastly | [Audit](fastly.md) |
| 8 | Vultr | [Audit](vultr.md) |
| 9 | Leaseweb | [Audit](leaseweb.md) |
| 9 | IONOS Cloud | [Audit](ionos-cloud.md) |
| 9 | UpCloud | [Audit](upcloud.md) |
| 10 | Runpod | [Audit](runpod.md) |
| 10 | Northflank | [Audit](northflank.md) |
| 10 | Hyperstack | [Audit](hyperstack.md) |
| 11 | Apify | [Audit](apify.md) |
| 11 | DNSimple | [Audit](dnsimple.md) |
| 11 | Venice | [Audit](venice.md) |
| 12 | Heroku | [Audit](heroku.md) |
| 12 | Novita AI | [Audit](novita.md) |
| 12 | Atlas Cloud | [Audit](atlas_cloud.md) |
| 13 | Railway | [Audit](railway.md) |
| 13 | Mistral AI | [Audit](mistral.md) |
| 13 | Better Stack | [Audit](better-stack.md) |
| 14 | Bright Data | [Audit](bright-data.md) |
| 14 | Aircloud | [Audit](aircloud.md) |
| 14 | MatMul Cloud | [Audit](matmul-cloud.md) |
| 15 | fal.ai | [Audit](fal.md) |
| 15 | Wasabi | [Audit](wasabi.md) |
| 15 | Cloudinary | [Audit](cloudinary.md) |
| 16 | Twilio | [Audit](twilio.md) |
| 16 | Turso | [Audit](turso.md) |
| 16 | Supabase | [Audit](supabase.md) |
| 17 | ElevenLabs | [Audit](elevenlabs.md) |
| 17 | bunny.net | [Audit](bunny.md) |
| 17 | Gandi | [Audit](gandi.md) |
| 18 | CircleCI | [Audit](circleci.md) |
| 18 | GitLab.com | [Audit](gitlab.md) |
| 18 | Sentry | [Audit](sentry.md) |
| 19 | Hostinger | [Audit](hostinger.md) |
| 19 | Civo | [Audit](civo.md) |
| 19 | Hetzner Cloud | [Audit](hetzner.md) |
| 20 | Mailgun | [Audit](mailgun.md) |
| 20 | Mailjet | [Audit](mailjet.md) |
| 20 | MailerSend | [Audit](mailersend.md) |
| 21 | Plivo | [Audit](plivo.md) |
| 21 | Telnyx | [Audit](telnyx.md) |
| 21 | Bird (MessageBird) | [Audit](bird.md) |
| 22 | DataForSEO | [Audit](dataforseo.md) |
| 22 | NanoGPT | [Audit](nanogpt.md) |
| 22 | Hanzo | [Audit](hanzo.md) |
| 23 | Postmark | [Audit](postmark.md) |
| 23 | Resend | [Audit](resend.md) |
| 23 | Brevo | [Audit](brevo.md) |
| 24 | DeepSeek | [Audit](deepseek.md) |
| 24 | Moonshot AI / Kimi | [Audit](moonshot.md) |
| 24 | SiliconFlow | [Audit](siliconflow.md) |
| 25 | Sumo Logic | [Audit](sumologic.md) |
| 25 | Twilio Segment | [Audit](segment.md) |
| 25 | Algolia | [Audit](algolia.md) |
| 26 | Twilio SendGrid | [Audit](sendgrid.md) |
| 26 | Mailtrap | [Audit](mailtrap.md) |
| 26 | BulkSMS | [Audit](bulksms.md) |
| 27 | Dynadot | [Audit](dynadot.md) |
| 27 | NameSilo | [Audit](namesilo.md) |
| 27 | AI/ML API | [Audit](aimlapi.md) |
| 28 | CloudConvert | [Audit](cloudconvert.md) |
| 28 | ConvertAPI | [Audit](convertapi.md) |
| 28 | PDF.co | [Audit](pdfco.md) |
| 29 | BrowserStack | [Audit](browserstack.md) |
| 29 | Sauce Labs | [Audit](saucelabs.md) |
| 29 | PagerDuty | [Audit](pagerduty.md) |
| 30 | Bannerbear | [Audit](bannerbear.md) |
| 30 | PDFShift | [Audit](pdfshift.md) |
| 30 | Bitly | [Audit](bitly.md) |
| 31 | GetBlock | [Audit](getblock.md) |
| 31 | Compute Network | [Audit](compute-network.md) |
| 31 | Tavily | [Audit](tavily.md) |
| 32 | ScraperAPI | [Audit](scraperapi.md) |
| 32 | ScrapingAnt | [Audit](scrapingant.md) |
| 32 | ScrapingBee | [Audit](scrapingbee.md) |
| 33 | Firecrawl | [Audit](firecrawl.md) |
| 33 | SearchApi | [Audit](searchapi.md) |
| 33 | SerpApi | [Audit](serpapi.md) |
| 34 | Serpex | [Audit](serpex.md) |

The [audit queue](queue.md) lists external adapters and links to their individual audits.
