<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, t, type Locale } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import type { loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';

  let { locale, report }: {
    locale: Locale;
    report: Awaited<ReturnType<typeof loadMonthlyForecastWithContracts>>;
  } = $props();

  const reasonKeys = {
    insufficient_days: 'forecast.insufficient',
    incomplete_history: 'forecast.incomplete',
    mixed_currencies: 'metric.unavailable',
    stale_history: 'forecast.stale'
  } as const;
  let dateFormat = $derived(new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }));
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', timeZone: 'UTC' }));
  let hasFixedCosts = $derived(report.rows.some(row => row.fixedCosts !== null));
  const lastIncludedDay = (end: string) => Date.parse(end) - 86_400_000;
</script>

<section class="panel" aria-labelledby="forecast-title">
  <header class="panel-heading">
    <h2 id="forecast-title">{t(locale, 'forecast.title')}</h2>
    <time datetime={report.periodStart}>{monthFormat.format(new Date(report.periodStart))}</time>
  </header>
  <p class="panel-note">{t(locale, 'forecast.description')}</p>
  {#if hasFixedCosts}<p class="panel-note">{t(locale, 'contracts.forecastHelp')}</p>{/if}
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
            <th scope="col">{t(locale, 'metric.days')}</th>
            <th scope="col">{t(locale, 'metric.forecast')}</th>
            {#if hasFixedCosts}<th scope="col">{t(locale,'contracts.monthEndTotal')}</th>{/if}
            <th scope="col">{t(locale, 'forecast.scenarioRange')}</th>
            <th scope="col">{t(locale, 'forecast.backtestError')}</th>
          </tr>
        </thead>
        <tbody>
          {#each report.rows as row (JSON.stringify([row.connectionId, row.resourceId, row.metricId, row.currency]))}
            {@const range = row.fixedCosts ? row.fixedCosts.scenarioRange : row.scenarioRange}
            <tr>
              <td><a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a></td>
              <td>
                {providerText(locale, row.providerId, row.metricId)}
                <span class="table-secondary">{row.resourceId}</span>
              </td>
              <td>{dateFormat.format(lastIncludedDay(row.observedThrough))}
                <span class="table-secondary">{t(locale,'common.updated')} ·
                  <time datetime={row.lastObservedAt}>{formatDateTime(locale,'UTC',row.lastObservedAt)}</time>
                </span>
              </td>
              <td>{formatNumber(locale,row.observedDays)}</td>
              <td>{row.forecast
                ? formatMoney(locale, row.forecast.currency, row.forecast.amount)
                : t(locale, row.reason === 'projected' ? 'metric.unavailable' : reasonKeys[row.reason])}</td>
              {#if hasFixedCosts}
                <td>
                  {#if row.fixedCosts}
                    {#if row.fixedCosts.monthEndTotal}
                      {formatMoney(locale,row.currency,row.fixedCosts.monthEndTotal.amount)}
                    {:else}
                      {t(locale,row.fixedCosts.unresolved === 0 ? 'metric.unavailable' : 'contracts.review')}
                    {/if}
                    {#if row.fixedCosts.billed && row.fixedCosts.scheduled}
                      <span class="table-secondary">{t(locale,'contracts.billed')} · {formatMoney(locale,row.currency,row.fixedCosts.billed.amount)}</span>
                      <span class="table-secondary">{t(locale,'contracts.scheduled')} · {formatMoney(locale,row.currency,row.fixedCosts.scheduled.amount)}</span>
                    {/if}
                  {:else}{t(locale,'common.emptyValue')}{/if}
                </td>
              {/if}
              <td>{range
                ? t(locale,'forecast.rangeAmounts',{
                    low:formatMoney(locale,row.currency,range.low.amount),
                    high:formatMoney(locale,row.currency,range.high.amount)
                  })
                : t(locale,'common.emptyValue')}</td>
              <td>{#if row.backtest}
                {formatMoney(locale,row.currency,row.backtest.meanAbsoluteError.amount)}
                <span class="table-secondary">{t(locale,'forecast.backtestDays',{count:formatNumber(locale,row.backtest.scoredDays)})}</span>
              {:else}{t(locale,'common.emptyValue')}{/if}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>
