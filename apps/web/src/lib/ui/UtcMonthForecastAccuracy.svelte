<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, t, type Locale } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import type { UtcMonthEndBacktest } from '$lib/server/utc-forecast-samples';

  let { locale, provider, backtests = [] }: {
    locale: Locale;
    provider: 'cloudflare' | 'github' | 'oci' | 'openai';
    backtests?: UtcMonthEndBacktest[];
  } = $props();

  const actualLabels = {
    cloudflare: 'forecast.utcMonthAccuracyCloudflareActual',
    github: 'forecast.utcMonthAccuracyGithubActual',
    oci: 'metric.actual',
    openai: 'metric.actual'
  } as const;
  const headingId = $props.id();
  const dayMilliseconds = 86_400_000;
  let firstBacktest = $derived(backtests[0]);
  const amount = (value: UtcMonthEndBacktest['forecast']) =>
    formatAlertValue(locale, value.amount, value.currency, 'money');
</script>

{#if firstBacktest}
  {@const { reportingPeriod, forecastDate } = firstBacktest}
  {@const start = reportingPeriod.periodStart.slice(0, 10)}
  {@const end = new Date(Date.parse(reportingPeriod.periodEnd) - dayMilliseconds).toISOString().slice(0, 10)}
  <section class="accuracy" aria-labelledby={headingId}>
    <h3 id={headingId}>
      {t(locale, 'forecast.utcMonthAccuracy', { provider: providerText(locale, provider, 'name') })}
    </h3>
    <p class="dates">
      <time datetime={start}>{formatCalendarDate(locale, start)}</time>
      – <time datetime={end}>{formatCalendarDate(locale, end)}</time> · {reportingPeriod.timeZone}
    </p>
    <p class="dates">
      {t(locale, 'forecast.utcMonthAccuracyCutoff')} ·
      <time datetime={forecastDate}>{formatCalendarDate(locale, forecastDate)}</time>
    </p>
    {#each backtests as backtest (backtest.forecast.currency)}
      <dl class="amounts" data-utc-month-backtest="ready" data-utc-month-backtest-provider={provider}
        data-utc-month-backtest-currency={backtest.forecast.currency}>
        <div>
          <dt>{t(locale, 'metric.forecast')}</dt>
          <dd data-utc-month-backtest-forecast={backtest.forecast.amount}>{amount(backtest.forecast)}</dd>
        </div>
        <div>
          <dt>{t(locale, actualLabels[provider])}</dt>
          <dd data-utc-month-backtest-actual={backtest.actual.amount}>{amount(backtest.actual)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'forecast.utcMonthAccuracyError')}</dt>
          <dd data-utc-month-backtest-absolute-error={backtest.absoluteError.amount}>{amount(backtest.absoluteError)}</dd>
        </div>
      </dl>
    {/each}
  </section>
{/if}

<style>
  .accuracy {
    display: grid;
    gap: .3rem;
    margin-block: .65rem;
    padding: .65rem .75rem;
    border: 1px solid var(--border);
    border-radius: 8px;
    font-size: .85rem;
    overflow-wrap: anywhere;
  }
  .accuracy h3, .dates { margin: 0; }
  .accuracy h3 { font-size: inherit; font-weight: 650; }
  .dates, .amounts dt { color: var(--text-muted); font-size: .8125rem; }
  .amounts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr));
    gap: .4rem .75rem;
    margin: .25rem 0 0;
  }
  .amounts + .amounts {
    border-block-start: 1px solid var(--border);
    padding-block-start: .5rem;
  }
  .amounts dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
</style>
