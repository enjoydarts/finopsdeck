# ADR 0001 · Cloudflare Worker and local runtime

FinOpsDeck uses TypeScript, SvelteKit, Tailwind CSS, and pnpm. The Cloudflare adapter builds the HTTP handler and static assets. A build step combines the HTTP, Queue, and Cron handlers in one Worker. Local preview runs that same build under Wrangler.

D1 stores settings, encrypted credentials, data, and time-limited job leases. Queues carry connection identifiers, generation numbers, timestamps, and lease tokens. The consumer claims a lease before calling a provider, and transactional writes check the generation and lease again. Cron can recover an expired lease.

Wrangler is the single Cloudflare CLI for this repository. The SvelteKit adapter emits its deployment configuration in Wrangler format. The checked-in configuration describes local bindings and serves as a template for self-hosted instances.

Two runtime secrets are configured at bootstrap. Locale, time zone, display currency, client tokens, and provider credentials are configured in the UI. The administrator enrolls a WebAuthn passkey after setup. The generated administrator access key remains available for recovery and for authorizing credential changes. Provider OAuth is tracked separately.

The application uses a same-origin referrer policy so native same-origin form navigation carries a valid request Origin. Cross-origin requests receive no referrer.
