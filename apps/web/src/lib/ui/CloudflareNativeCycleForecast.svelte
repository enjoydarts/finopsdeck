<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatNumber, t, type Locale } from '$lib/i18n';
  import type { CloudflareNativeCycleForecast as CycleForecast } from '$lib/server/cloudflare-native-cycle-forecast';

  let { locale, cycle, id, standalone = false, canImportHistory = false }: {
    locale: Locale;
    cycle: CycleForecast;
    id: string;
    standalone?: boolean;
    canImportHistory?: boolean;
  } = $props();

  const dayMilliseconds = 86_400_000;
  const timestampOptions = {
    timeZone: 'UTC', timeZoneName: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit'
  } as const;
  const time = $derived(new Intl.DateTimeFormat(locale, timestampOptions));
  const timeWithMillis = $derived(new Intl.DateTimeFormat(locale, { ...timestampOptions, fractionalSecondDigits: 3 }));
  const connectionPath = $derived('/connections/' + encodeURIComponent(cycle.connection.id));
  const stateLabels = {
    not_covered: 'cloudflareBilling.r2NotCovered',
    no_subscription: 'cloudflareBilling.r2NoCurrentSubscription',
    unconfirmed_period: 'cloudflareNativeCycle.unconfirmedPeriod',
    different_periods: 'cloudflareNativeCycle.differentPeriods',
    waiting_for_history: 'cloudflareNativeCycle.waitingForHistory'
  } as const;
  const reasons = {
    projected: 'common.unavailable',
    insufficient_days: 'forecast.insufficient',
    incomplete_history: 'forecast.incomplete',
    adjustments_present: 'cloudflareNativeCycle.adjustments',
    subscription_unconfirmed: 'cloudflareNativeCycle.subscriptionUnconfirmed'
  } as const;

  let history = $derived.by(() => {
    if (!canImportHistory || !cycle.periodStart || !cycle.expectedThrough) return null;
    const first = Math.ceil(Date.parse(cycle.periodStart) / dayMilliseconds) * dayMilliseconds;
    const end = Math.floor(Date.parse(cycle.expectedThrough) / dayMilliseconds) * dayMilliseconds;
    const completeDays = (end - first) / dayMilliseconds;
    if (completeDays < 3 || !cycle.rows.some(row => row.reason === 'incomplete_history' && row.observedDays < completeDays)) {
      return null;
    }
    return { from: first, to: end - dayMilliseconds };
  });

  function timestamp(value: string) {
    const instant = new Date(value);
    return (instant.getUTCMilliseconds() ? timeWithMillis : time).format(instant);
  }

  function amount(value: { currency: string; amount: string }) {
    return formatAlertValue(locale, value.amount, value.currency, 'money');
  }
</script>

<section class="panel native-cycle" aria-labelledby={id} data-cloudflare-native-cycle-forecast={cycle.state}>
  <header class="panel-heading">
    <div>
      {#if standalone}
        <h2 {id}>{t(locale, 'cloudflareNativeCycle.title')}</h2>
      {:else}
        <h3 {id}>{t(locale, 'cloudflareNativeCycle.title')}</h3>
      {/if}
      <p>{t(locale, 'cloudflareNativeCycle.scope')}</p>
    </div>
  </header>
  <dl class="overview-facts">
    <div>
      <dt>{t(locale, 'common.connection')}</dt>
      <dd><a href={connectionPath + '?view=billing'}>{cycle.connection.label}</a></dd>
    </div>
    <div>
      <dt>{t(locale, 'catalogPrice.observed')}</dt>
      <dd><time datetime={cycle.checkedAt}>{timestamp(cycle.checkedAt)}</time></dd>
    </div>
    {#if cycle.periodStart}
      <div>
        <dt>{t(locale, 'cloudflareBilling.periodStart')}</dt>
        <dd><time datetime={cycle.periodStart}>{timestamp(cycle.periodStart)}</time></dd>
      </div>
    {/if}
    {#if cycle.periodEnd}
      <div>
        <dt>{t(locale, 'cloudflareBilling.periodEnd')}</dt>
        <dd><time datetime={cycle.periodEnd}>{timestamp(cycle.periodEnd)}</time></dd>
      </div>
    {/if}
    {#if cycle.expectedThrough}
      <div>
        <dt>{t(locale, 'cloudflareNativeCycle.historyCutoff')}</dt>
        <dd><time datetime={cycle.expectedThrough}>{timestamp(cycle.expectedThrough)}</time></dd>
      </div>
    {/if}
    {#if cycle.subscriptionCount !== undefined}
      <div>
        <dt>{t(locale, 'cloudflareBilling.subscriptions')}</dt>
        <dd>{formatNumber(locale, cycle.subscriptionCount)}</dd>
      </div>
    {/if}
  </dl>
  {#if cycle.state !== 'ready'}
    <p class="panel-note" role="status">{t(locale, stateLabels[cycle.state])}</p>
  {/if}
  {#if cycle.rows.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={id} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'common.currency')}</th>
          <th scope="col" class="amount">{t(locale, 'cloudflareNativeCycle.completeDays')}</th>
          <th scope="col" class="amount">{t(locale, 'forecast.utcMonthAccuracyCloudflareActual')}</th>
          <th scope="col">{t(locale, 'cloudflareNativeCycle.estimate')}</th>
          <th scope="col">{t(locale, 'forecast.scenarioRange')}</th>
        </tr></thead>
        <tbody>
          {#each cycle.rows as row (row.currency)}
            <tr data-cloudflare-native-cycle-currency={row.currency} data-cloudflare-native-cycle-reason={row.reason}>
              <th scope="row"><bdi>{row.currency}</bdi></th>
              <td class="amount">{formatNumber(locale, row.observedDays)}</td>
              <td class="amount"><bdi>{row.observed ? amount(row.observed) : t(locale, 'common.unavailable')}</bdi></td>
              <td>{row.forecast ? amount(row.forecast) : t(locale, reasons[row.reason])}</td>
              <td>{row.scenarioRange ? t(locale, 'forecast.rangeAmounts', {
                low: amount(row.scenarioRange.low), high: amount(row.scenarioRange.high)
              }) : t(locale, 'common.emptyValue')}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
  {#if history}
    <p class="panel-note history-link">
      <a href={connectionPath + '#history-import-title'}>{t(locale, 'cloudflareNativeCycle.importHistory', {
        from: formatCalendarDate(locale, history.from), to: formatCalendarDate(locale, history.to)
      })}</a>
    </p>
  {/if}
  {#if cycle.backtest}
    {@const backtest = cycle.backtest}
    {@const backtestId = id + '-backtest'}
    <section class="backtest" aria-labelledby={backtestId} data-cloudflare-native-cycle-backtest>
      <header class="panel-heading">
        {#if standalone}
          <h3 id={backtestId}>{t(locale, 'cloudflareNativeCycle.backtestTitle')}</h3>
        {:else}
          <h4 id={backtestId}>{t(locale, 'cloudflareNativeCycle.backtestTitle')}</h4>
        {/if}
      </header>
      <dl class="overview-facts">
        <div>
          <dt>{t(locale, 'cloudflareBilling.periodStart')}</dt>
          <dd><time datetime={backtest.periodStart}>{timestamp(backtest.periodStart)}</time></dd>
        </div>
        <div>
          <dt>{t(locale, 'cloudflareBilling.periodEnd')}</dt>
          <dd><time datetime={backtest.periodEnd}>{timestamp(backtest.periodEnd)}</time></dd>
        </div>
        <div>
          <dt>{t(locale, 'cloudflareNativeCycle.backtestIssuedAt')}</dt>
          <dd><time datetime={backtest.issuedAt}>{timestamp(backtest.issuedAt)}</time></dd>
        </div>
      </dl>
      {#if backtest.requiresClosingReview && backtest.rows.some(row => row.actual === null)}
        <p class="panel-note">{t(locale, 'cloudflareNativeCycle.backtestClosingReview')}</p>
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby={backtestId} tabindex="0">
        <table>
          <thead><tr>
            <th scope="col">{t(locale, 'common.currency')}</th>
            <th scope="col" class="amount">{t(locale, 'metric.forecast')}</th>
            <th scope="col" class="amount">{t(locale, 'forecast.utcMonthAccuracyCloudflareActual')}</th>
            <th scope="col" class="amount">{t(locale, 'forecast.utcMonthAccuracyError')}</th>
          </tr></thead>
          <tbody>
            {#each backtest.rows as row (row.currency)}
              <tr data-cloudflare-native-cycle-backtest-currency={row.currency}>
                <th scope="row"><bdi>{row.currency}</bdi></th>
                <td class="amount"><bdi>{amount(row.forecast)}</bdi></td>
                <td class="amount">
                  <bdi>{row.actual ? amount(row.actual) : t(locale, 'common.unavailable')}</bdi>
                  {#if row.actualAsOf}
                    <span class="table-secondary actual-observation">
                      <span class="sr-only">{t(locale, 'metric.observed')} </span>
                      <time datetime={row.actualAsOf}>{timestamp(row.actualAsOf)}</time>
                    </span>
                  {/if}
                </td>
                <td class="amount"><bdi>{row.absoluteError ? amount(row.absoluteError) : t(locale, 'common.unavailable')}</bdi></td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>
  {/if}
</section>

<style>
  .native-cycle {
    min-inline-size: 0;
  }

  .history-link {
    margin-block-start: 0.75rem;
  }

  .backtest {
    border-block-start: 1px solid var(--border);
  }

  .backtest .panel-heading h4 {
    margin: 0;
    font-size: 0.94rem;
    font-weight: 650;
  }

  .backtest thead th {
    white-space: normal;
  }

  .backtest tbody th {
    min-inline-size: 0;
  }

  .actual-observation time {
    white-space: normal;
  }

  .amount {
    text-align: end;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
</style>
