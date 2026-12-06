<script lang="ts">
  import { exactNumberFormatter, formatCalendarDate, formatNumber, t, type Locale } from '$lib/i18n';
  import type { PageData } from './$types';

  type Report = NonNullable<PageData['scopedFixedCosts']>;
  let { report, locale }: { report: Report; locale: Locale } = $props();

  const states = {
    empty: 'contracts.noRenewals',
    choose_connection: 'overviewFixedCosts.chooseScope',
    unsupported_scope: 'overviewFixedCosts.unsupportedScope',
    unsupported_period: 'overviewFixedCosts.periodScope',
    too_many: 'contracts.truncated',
    unavailable: 'overviewFixedCosts.unavailable'
  } as const;
  const statuses = {
    scheduled: 'contracts.scheduled',
    billed: 'contracts.billed',
    review: 'contracts.review',
    unknown_tax: 'contracts.taxUnknown',
    payer_missing: 'contracts.payerMissing'
  } as const;

  let month = $derived(new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: report.timeZone })
    .format(Date.parse(report.periodStart)));

  function evidenceHref(row: Report['rows'][number]) {
    const fragment = row.connectionId ? '#contract-match' : '#contract-summary';
    return '/costs/contracts/' + encodeURIComponent(row.contractId) + '?renewalOn=' + encodeURIComponent(row.renewalOn) + fragment;
  }
</script>

<section class="panel" id="overview-scoped-fixed-costs" aria-labelledby="overview-scoped-fixed-costs-title"
  data-overview-fixed-costs-state={report.state} data-overview-fixed-costs-time-zone={report.timeZone}
  data-overview-fixed-costs-period-start={report.periodStart} data-overview-fixed-costs-period-end={report.periodEnd}>
  <header class="panel-heading">
    <div>
      <h2 id="overview-scoped-fixed-costs-title">{t(locale, 'contracts.cashSchedule')}</h2>
      <p><time datetime={report.periodStart.slice(0, 7)}>{month}</time> · {report.timeZone}</p>
      {#if report.connection || report.project}
        <p>
          {#if report.connection}
            <a href={'/connections/' + encodeURIComponent(report.connection.id)}>{report.connection.label}</a>
          {/if}
          {#if report.connection && report.project} · {/if}
          {#if report.project}{t(locale, 'projects.project')} · {report.project.name}{/if}
        </p>
      {/if}
    </div>
    <a href="/costs/contracts#contract-cash">{t(locale, 'contracts.title')}</a>
  </header>

  {#if report.state !== 'ready'}
    <p class="panel-empty" role="status">{t(locale, states[report.state])}</p>
  {:else}
    <ul class="fixed-totals">
      {#each report.totals as total (total.currency)}
        {@const money = exactNumberFormatter(locale, total.currency)}
        <li class="fixed-total" data-forecast-fixed-currency={total.currency}>
          <h3>{total.currency}</h3>
          <dl>
            <div>
              <dt>{t(locale, 'contracts.scheduled')}</dt>
              <dd>{total.scheduled ? money(total.scheduled.amount) : t(locale, 'common.unknown')}</dd>
            </div>
            <div>
              <dt>{t(locale, 'contracts.billed')}</dt>
              <dd>
                {total.billed ? money(total.billed.amount) : t(locale, 'common.unknown')}
                {#if total.recordedInvoiceBilled}
                  {@const recorded = total.recordedInvoiceBilled}
                  <span class="secondary" data-cloudflare-recorded-invoice-billed={recorded.amount}>
                    {t(locale, 'cloudflareFixedInvoice.included', { amount: money(recorded.amount) })}
                  </span>
                {/if}
              </dd>
            </div>
            <div>
              <dt>{t(locale, 'dashboard.fixedCostsUnresolved')}</dt>
              <dd>{formatNumber(locale, total.unresolved)}</dd>
            </div>
          </dl>
        </li>
      {/each}
    </ul>
    <ul class="record-list">
      {#each report.rows as row (row.contractId + '/' + row.renewalOn)}
        {@const amount = row.state === 'billed' ? row.billed : row.state === 'scheduled' ? row.payable : null}
        <li>
          <div>
            <a href={evidenceHref(row)}>
              {row.contractName} · <time datetime={row.renewalOn}>{formatCalendarDate(locale, row.renewalOn)}</time>
            </a>
            <p class="secondary">
              {t(locale, statuses[row.state])}
              {#if row.recordedInvoice} · {t(locale, 'cloudflareFixedInvoice.recorded')}{/if}
            </p>
          </div>
          {#if amount}
            <span class="amount">{exactNumberFormatter(locale, amount.currency)(amount.amount)}</span>
          {/if}
        </li>
      {/each}
    </ul>
    {#if report.more}
      <p class="secondary preview-note">{t(locale, 'overviewFixedCosts.moreRenewals')}</p>
    {/if}
  {/if}
</section>

<style>
  .panel { overflow-wrap: anywhere; }
  .panel-heading { flex-wrap: wrap; }
  .fixed-totals {
    display: grid;
    gap: .55rem;
    margin: 0;
    padding: .85rem 1rem;
    list-style: none;
  }
  .fixed-total {
    padding: .65rem .75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  h3 { font-size: .95rem; font-weight: 650; }
  dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
    gap: .45rem .75rem;
    margin: .35rem 0 0;
  }
  dt, .secondary { color: var(--text-muted); font-size: .8125rem; }
  dd, .amount { font-variant-numeric: tabular-nums; }
  dd { margin: .15rem 0 0; }
  .secondary { display: block; }
  .record-list { border-block-start: 1px solid var(--border); }
  .preview-note { padding: .65rem 1.15rem; }
</style>
