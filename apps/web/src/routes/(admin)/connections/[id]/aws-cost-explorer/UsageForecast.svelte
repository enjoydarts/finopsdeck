<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import type { PageData } from './$types';

  let { locale, forecast }: { locale: Locale; forecast: PageData['forecast'] } = $props();

  const statusLabels = {
    shortHistory: 'awsCostExplorer.usageForecastShortHistory',
    stale: 'awsCostExplorer.usageForecastStale',
    missingEvidence: 'awsCostExplorer.usageForecastMissingEvidence',
    adjustment: 'awsCostExplorer.usageForecastAdjustment'
  } as const;

  function lastIncludedDay(end: string) {
    return new Date(Date.parse(end) - 86_400_000).toISOString().slice(0, 10);
  }

  function money(amount: string, currency: string) {
    return formatAlertValue(locale, amount, currency, 'money');
  }
</script>

{#snippet dateRange(from: string, to: string)}
  <time datetime={from}>{formatCalendarDate(locale, from)}</time>
  {#if from !== to}
    <span>–</span>
    <time datetime={to}>{formatCalendarDate(locale, to)}</time>
  {/if}
  <span>UTC</span>
{/snippet}

<section id="aws-cost-explorer-usage-forecast" class="panel" aria-labelledby="aws-cost-explorer-usage-forecast-title">
  <header class="panel-heading">
    <div>
      <h2 id="aws-cost-explorer-usage-forecast-title">{t(locale, 'awsCostExplorer.usageForecastTitle')}</h2>
      <p>{t(locale, 'awsCostExplorer.usageForecastScope')}</p>
      {#if forecast?.rows.some(row => row.projection)}
        <p>{t(locale, 'awsCostExplorer.usageForecastMethod')}</p>
      {/if}
    </div>
  </header>

  {#if forecast}
    <dl class="forecast-evidence facts">
      <div>
        <dt>{t(locale, 'awsCostExplorer.usageForecastPeriod')}</dt>
        <dd>{@render dateRange(forecast.periodStart, lastIncludedDay(forecast.periodEnd))}</dd>
      </div>
      <div>
        <dt>{t(locale, 'awsCostExplorer.usageForecastSourceDates')}</dt>
        <dd>{@render dateRange(forecast.from, forecast.to)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'awsCostExplorer.usageForecastRetrieved')}</dt>
        <dd><time datetime={forecast.observedAt}>{formatDateTime(locale, 'UTC', forecast.observedAt)}</time> UTC</dd>
      </div>
    </dl>

    {#each forecast.rows as { currency, status, projection, backtest } (currency)}
      <div class="currency-forecast" data-aws-cost-explorer-usage-forecast-currency={currency}
        data-aws-cost-explorer-usage-forecast-status={status}>
        <h3><bdi>{currency}</bdi></h3>
        {#if projection}
          <dl class="facts">
            <div>
              <dt>{t(locale, 'awsCostExplorer.usageForecastProjected')}</dt>
              <dd class="projection numeric-value"><bdi>{money(projection.monthEndAmount, currency)}</bdi></dd>
            </div>
            <div>
              <dt>{t(locale, 'awsCostExplorer.usageForecastObserved')}</dt>
              <dd class="numeric-value"><bdi>{money(projection.observedAmount, currency)}</bdi></dd>
            </div>
            <div>
              <dt>{t(locale, 'forecast.scenarioRange')}</dt>
              <dd class="numeric-value"><bdi>{t(locale, 'forecast.rangeAmounts', {
                low: money(projection.lowerAmount, currency), high: money(projection.upperAmount, currency)
              })}</bdi></dd>
            </div>
          </dl>
          <dl class="facts">
            <div>
              <dt>{t(locale, 'awsCostExplorer.usageForecastObservedDays')}</dt>
              <dd>{formatNumber(locale, projection.observedDays)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'forecast.observedThrough')}</dt>
              <dd><time datetime={projection.observedThrough}>{formatCalendarDate(locale, projection.observedThrough)}</time></dd>
            </div>
          </dl>
        {:else if status !== 'ready'}
          <p class="forecast-detail">{t(locale, statusLabels[status])}</p>
        {/if}

        {#if backtest}
          <div class="forecast-replay">
            <h4>{t(locale, 'awsCostExplorer.usageForecastReplay')}</h4>
            <p class="forecast-detail">{t(locale, 'awsCostExplorer.usageForecastReplayMethod')}</p>
            <dl class="facts">
              <div>
                <dt>{t(locale, 'common.period')}</dt>
                <dd>{@render dateRange(backtest.periodStart, lastIncludedDay(backtest.periodEnd))}</dd>
              </div>
              <div>
                <dt>{t(locale, 'awsCostExplorer.usageForecastReplayStart')}</dt>
                <dd>{@render dateRange(backtest.forecastDate, backtest.forecastDate)}</dd>
              </div>
            </dl>
            <dl class="facts">
              <div>
                <dt>{t(locale, 'metric.forecast')}</dt>
                <dd class="numeric-value"><bdi>{money(backtest.forecastAmount, currency)}</bdi></dd>
              </div>
              <div>
                <dt>{t(locale, 'awsCostExplorer.usageForecastReplayTotal')}</dt>
                <dd class="numeric-value"><bdi>{money(backtest.actualAmount, currency)}</bdi></dd>
              </div>
              <div>
                <dt>{t(locale, 'forecast.utcMonthAccuracyError')}</dt>
                <dd class="numeric-value"><bdi>{money(backtest.absoluteError, currency)}</bdi></dd>
              </div>
            </dl>
          </div>
        {/if}
      </div>
    {:else}
      <p class="panel-empty">{t(locale, 'awsCostExplorer.usageForecastNoCurrency')}</p>
    {/each}
  {:else}
    <p class="panel-empty">{t(locale, 'awsCostExplorer.usageForecastRequestHint')}</p>
  {/if}
</section>

<style>
  .facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr));
    gap: 0.55rem 1.25rem;
    margin: 0;
  }

  .facts dt,
  .forecast-detail {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .facts dd {
    margin: 0.18rem 0 0;
    overflow-wrap: anywhere;
  }

  .forecast-evidence {
    padding: 0.8rem 16px;
    background: var(--surface-muted);
  }

  .currency-forecast {
    display: grid;
    gap: 0.75rem;
    min-inline-size: 0;
    padding: 1rem 16px;
    border-block-start: 1px solid var(--border);
  }

  .projection {
    font-size: 1.25rem;
  }

  .forecast-replay {
    display: grid;
    gap: 0.48rem;
    padding-block-start: 0.65rem;
    border-block-start: 1px solid var(--border);
  }
</style>
