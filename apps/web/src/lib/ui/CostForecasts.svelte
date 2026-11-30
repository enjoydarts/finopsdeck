<script lang="ts">
  import { formatMoney, t, type Locale } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import type { loadCurrentForecasts } from '$lib/server/forecasts';

  let { locale, report }: {
    locale: Locale;
    report: Awaited<ReturnType<typeof loadCurrentForecasts>>;
  } = $props();

  const reasonKeys = {
    insufficient_days: 'forecast.insufficient',
    incomplete_history: 'forecast.incomplete',
    mixed_currencies: 'metric.unavailable',
    stale_history: 'forecast.stale'
  } as const;
  let dateFormat = $derived(new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }));
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', timeZone: 'UTC' }));
  const lastIncludedDay = (end: string) => Date.parse(end) - 86_400_000;
</script>

<section class="panel" aria-labelledby="forecast-title">
  <header class="panel-heading">
    <h2 id="forecast-title">{t(locale, 'forecast.title')}</h2>
    <time datetime={report.periodStart}>{monthFormat.format(new Date(report.periodStart))}</time>
  </header>
  <p class="panel-note">{t(locale, 'forecast.description')}</p>
  {#if report.truncated}
    <p class="panel-empty">{t(locale, 'forecast.tooMany')}</p>
  {:else if !report.rows.length}
    <p class="panel-empty">{t(locale, 'forecast.empty')}</p>
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="forecast-title" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">{t(locale, 'common.connection')}</th>
            <th scope="col">{t(locale, 'metric.metric')}</th>
            <th scope="col">{t(locale, 'forecast.observedThrough')}</th>
            <th scope="col">{t(locale, 'metric.forecast')}</th>
          </tr>
        </thead>
        <tbody>
          {#each report.rows as row (JSON.stringify([row.connectionId, row.resourceId, row.metricId, row.currency]))}
            <tr>
              <td><a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a></td>
              <td>
                {providerText(locale, row.providerId, row.metricId)}
                <span class="table-secondary">{row.resourceId}</span>
              </td>
              <td>{dateFormat.format(lastIncludedDay(row.observedThrough))}</td>
              <td>{row.forecast
                ? formatMoney(locale, row.forecast.currency, row.forecast.amount)
                : t(locale, row.reason === 'projected' ? 'metric.unavailable' : reasonKeys[row.reason])}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>
