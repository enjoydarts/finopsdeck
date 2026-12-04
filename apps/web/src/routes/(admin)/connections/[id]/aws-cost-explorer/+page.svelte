<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t } from '$lib/i18n';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import { lookup } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const locale = $derived(data.locale);
  const quote = $derived(form?.quote);
  const report = $derived(data.report);
  const groupingLabels = { total: 'awsCostExplorer.dailyTotal', service: 'awsCostExplorer.byService' } as const;
  const errorLabels = {
    invalidInput: 'awsCostExplorer.invalidInput',
    confirmationRequired: 'awsCostExplorer.confirmationRequired',
    quoteUnavailable: 'awsCostExplorer.quoteUnavailable',
    unavailable: 'awsCostExplorer.unavailable',
    running: 'awsCostExplorer.running',
    credentialsChanged: 'awsCostExplorer.credentialsChanged',
    providerFailure: 'awsCostExplorer.providerFailure',
    unauthorized: 'awsCostExplorer.unauthorized',
    rateLimited: 'awsCostExplorer.rateLimited',
    tooLarge: 'awsCostExplorer.tooLarge',
    timeout: 'awsCostExplorer.timeout'
  } as const;
  const maxCost = $derived(formatAlertValue(locale, data.maxCostUsd, 'USD', 'money'));
  let selectedService = $state('');
  const services = $derived([...new Set((report?.days ?? []).flatMap(day =>
    day.amounts.flatMap(row => row.service === null ? [] : [row.service])))].sort((a,b) => a.localeCompare(b,locale)));
  const chartService = $derived(services.includes(selectedService) ? selectedService : services[0]);
  const chartSamples = $derived(Map.groupBy((report?.days ?? []).flatMap(day => day.amounts
    .filter(row => report?.grouping === 'total' || row.service === chartService)
    .map(row => ({
      at: day.date, calendarDate: true, value: row.amount, currency: row.currency
    }))), sample => sample.currency));

  function estimateLabel(estimated: boolean | null) {
    if (estimated === null) return t(locale, 'common.unknown');
    return t(locale, estimated ? 'metric.estimated' : 'awsCostExplorer.estimateFlagOff');
  }
</script>

<svelte:head>
  <title>{t(locale, 'awsCostExplorer.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={'/connections/' + encodeURIComponent(data.connection.id) + '?view=billing'}>
      {data.connection.label}
    </a>
    <h1>{t(locale, 'awsCostExplorer.title')}</h1>
    <p class="page-description">{t(locale, 'awsCostExplorer.description')}</p>
  </div>
</header>

<section class="panel form-panel query-panel" aria-labelledby="aws-cost-explorer-query">
  <h2 id="aws-cost-explorer-query">{t(locale, 'awsCostExplorer.requestReport')}</h2>
  <p id="aws-cost-explorer-range">{t(locale, 'awsCostExplorer.range', { max: formatNumber(locale, data.maxDays) })}</p>
  <p id="aws-cost-explorer-pricing">
    {t(locale, 'awsCostExplorer.pricing', {
      perRequest: formatAlertValue(locale, data.costPerRequestUsd, 'USD', 'money'),
      count: formatNumber(locale, data.maxRequests),
      maxCost
    })}
    <a href="https://aws.amazon.com/aws-cost-management/aws-cost-explorer/pricing/" target="_blank" rel="noreferrer">
      {t(locale, 'awsCostExplorer.awsPricing')}
    </a>
  </p>

  {#if data.available}
    <form class="filter-bar query-form" method="POST" action="?/prepare" aria-describedby="aws-cost-explorer-range aws-cost-explorer-pricing">
      <label class="field">
        <span>{t(locale, 'common.from')}</span>
        <input type="date" name="from" value={form?.input?.from ?? quote?.from ?? data.defaults.from} max={data.defaults.to} required />
      </label>
      <label class="field">
        <span>{t(locale, 'common.to')}</span>
        <input type="date" name="to" value={form?.input?.to ?? quote?.to ?? data.defaults.to} max={data.defaults.to} required />
      </label>
      <label class="field">
        <span>{t(locale, 'awsCostExplorer.grouping')}</span>
        <select name="grouping" value={form?.input?.grouping ?? quote?.grouping ?? data.defaults.grouping}>
          {#each Object.entries(groupingLabels) as [grouping, label] (grouping)}
            <option value={grouping}>{t(locale, label)}</option>
          {/each}
        </select>
      </label>
      <button type="submit" class={['button', quote ? 'button-secondary' : 'button-primary']}>
        {t(locale, 'awsCostExplorer.prepare')}
      </button>
    </form>
  {/if}

  {#if form?.error}
    <p class="request-error" role="alert">
      {t(locale, lookup(errorLabels, form.error) ?? 'awsCostExplorer.providerFailure')}
      {#if 'retryAt' in form && typeof form.retryAt === 'string'}
        {t(locale, 'awsCostExplorer.retryAfter', { when: formatDateTime(locale, 'UTC', form.retryAt) })}
      {/if}
    </p>
  {:else if !data.available}
    <p role="status">{t(locale, 'awsCostExplorer.unavailable')}</p>
  {/if}

  <details class="disclosure setup" open={form?.error === 'unauthorized'}>
    <summary>{t(locale, 'awsCostExplorer.setup')}</summary>
    <div class="disclosure-body">
      <p>{t(locale, 'awsCostExplorer.setupInstructions')}
        <a href="https://docs.aws.amazon.com/cost-management/latest/userguide/ce-enable.html" target="_blank" rel="noreferrer">
          {t(locale, 'awsCostExplorer.setupGuide')}
        </a>
      </p>
    </div>
  </details>
</section>

{#snippet dateRange(from: string, to: string)}
  <time datetime={from}>{formatCalendarDate(locale, from)}</time>
  {#if from !== to}
    <span>–</span>
    <time datetime={to}>{formatCalendarDate(locale, to)}</time>
  {/if}
  <span>UTC</span>
{/snippet}

{#if data.available && quote}
  <section class="panel form-panel query-panel" aria-labelledby="aws-cost-explorer-confirmation">
    <h2 id="aws-cost-explorer-confirmation">{t(locale, 'awsCostExplorer.confirmation')}</h2>
    <p>{@render dateRange(quote.from, quote.to)} · {t(locale, groupingLabels[quote.grouping])}</p>
    <p id="aws-cost-explorer-expiry">
      {t(locale, 'awsCostExplorer.expiresAt', { when: formatDateTime(locale, 'UTC', quote.expiresAt) })}
    </p>
    <form class="stack-form confirm-form" method="POST" action="?/confirm" aria-describedby="aws-cost-explorer-expiry aws-cost-explorer-pricing">
      <input type="hidden" name="quoteId" value={quote.id} />
      <label class="charge-acceptance">
        <input type="checkbox" name="acceptCharge" value="yes" required />
        <span>{t(locale, 'awsCostExplorer.acceptCharge', { maxCost })}</span>
      </label>
      <button type="submit" class="button button-primary">{t(locale, 'awsCostExplorer.confirm')}</button>
    </form>
  </section>
{/if}

{#if report}
  <section class="panel" aria-labelledby="aws-cost-explorer-result">
    <header class="panel-heading">
      <div>
        <h2 id="aws-cost-explorer-result">{t(locale, 'awsCostExplorer.savedReport')}</h2>
        <p>{@render dateRange(report.from, report.to)} · {t(locale, groupingLabels[report.grouping])}</p>
        <p>{t(locale, 'awsCostExplorer.retrieved', {
          when: formatDateTime(locale, 'UTC', report.observedAt),
          count: formatNumber(locale, report.requestCount)
        })}</p>
      </div>
    </header>
    {#if chartSamples.size}
      <div class="daily-charts">
        {#if services.length > 1}
          <label class="field">
            <span>{t(locale, 'costChanges.service')}</span>
            <select value={chartService} onchange={(event) => selectedService = event.currentTarget.value}>
              {#each services as service (service)}<option value={service}>{service}</option>{/each}
            </select>
          </label>
        {/if}
        {#each chartSamples as [currency, samples] (currency)}
          {@const label = (chartService ?? t(locale, 'awsCostExplorer.dailyTotal')) + ' · ' + currency}
          <h3>{label}</h3>
          <MetricTimeSeries {locale} timeZone="UTC" {label} mode="line" grain="daily" {samples}
            dateLabel={t(locale, 'awsCostExplorer.date')}
            formatValue={(value) => formatAlertValue(locale, value, currency, 'money')}
            formatAxisValue={(value) => formatNumber(locale, value, { maximumSignificantDigits: 3 })} />
        {/each}
      </div>
    {/if}
    {#if report.days.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby="aws-cost-explorer-result" tabindex="0">
        <table>
          <thead>
            <tr>
              <th scope="col">{t(locale, 'awsCostExplorer.date')}</th>
              {#if report.grouping === 'service'}<th scope="col">{t(locale, 'costChanges.service')}</th>{/if}
              <th scope="col" class="numeric-value">{t(locale, 'awsCostExplorer.amount')}</th>
              <th scope="col">{t(locale, 'awsCostExplorer.estimateStatus')}</th>
            </tr>
          </thead>
          {#each report.days as day (day.date)}
            {@const rows = [...day.amounts,...(day.missingServices ?? []).map(service => ({service,amount:null,currency:null}))]}
            <tbody>
              {#each rows as row, rowIndex (JSON.stringify([row.service, row.currency]))}
                <tr>
                  {#if rowIndex === 0}
                    <th scope="rowgroup" rowspan={rows.length}><time datetime={day.date}>{formatCalendarDate(locale, day.date)}</time></th>
                  {/if}
                  {#if report.grouping === 'service'}<th scope="row"><bdi>{row.service ?? t(locale, 'common.unknown')}</bdi></th>{/if}
                  <td class="numeric-value"><bdi>{row.amount !== null && row.currency !== null
                    ? formatAlertValue(locale, row.amount, row.currency, 'money') : t(locale, 'common.unavailable')}</bdi></td>
                  {#if rowIndex === 0}<td rowspan={rows.length}>{estimateLabel(day.estimated)}</td>{/if}
                </tr>
              {:else}
                <tr>
                  <th scope="row"><time datetime={day.date}>{formatCalendarDate(locale, day.date)}</time></th>
                  <td colspan={report.grouping === 'service' ? 2 : 1}>{t(locale, 'history.noData')}</td>
                  <td>{estimateLabel(day.estimated)}</td>
                </tr>
              {/each}
            </tbody>
          {/each}
        </table>
      </div>
    {:else}
      <p class="panel-empty">{t(locale, 'history.noData')}</p>
    {/if}
  </section>
{/if}

<style>
  .query-panel {
    max-inline-size: 46rem;
  }

  .query-panel > p + p {
    margin-block-start: 0.55rem;
  }

  .query-form {
    padding: 0;
    margin-block-start: 1rem;
  }

  .request-error {
    color: var(--danger);
    margin-block-start: 0.8rem;
  }

  .confirm-form {
    justify-items: start;
    margin-block-start: 0.7rem;
  }

  .charge-acceptance {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    min-block-size: 44px;
    cursor: pointer;
  }

  .charge-acceptance input {
    flex: none;
    inline-size: 1rem;
    block-size: 1rem;
  }

  .setup {
    margin-block-start: 0.8rem;
  }

  .daily-charts {
    display: grid;
    gap: 0.5rem;
    padding: 16px;
    border-block-end: 1px solid var(--border);
  }
</style>
