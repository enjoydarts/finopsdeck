<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { providerName } from '$lib/ui/measurements';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import type { DashboardCostComparisonReport } from '$lib/server/cost-changes';
  import type { DashboardForecastReport } from '$lib/server/fixed-cost-forecast';

  let { locale, comparison, forecast }: {
    locale: Locale;
    comparison: DashboardCostComparisonReport[] | null;
    forecast: DashboardForecastReport | null;
  } = $props();

  const calendarTimeZone = 'UTC';
  const dayMilliseconds = 86_400_000;
  const comparisonStates = {
    waiting_for_period: 'dashboard.comparisonWaiting',
    no_connection: 'costChanges.noConnection',
    ambiguous_scope: 'costChanges.ambiguous',
    unavailable: 'costChanges.unavailable',
    too_many: 'costChanges.tooMany'
  } as const;
  const forecastReasons = {
    projected: 'common.unavailable',
    insufficient_days: 'forecast.insufficient',
    incomplete_history: 'forecast.incomplete',
    mixed_currencies: 'common.unavailable',
    stale_history: 'forecast.stale'
  } as const;
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: calendarTimeZone }));
  type Window = NonNullable<DashboardCostComparisonReport['windows']>['current'];
  type ForecastRow = DashboardForecastReport['rows'][number];
  type ScenarioRange = NonNullable<ForecastRow['scenarioRange']>;

  function inclusiveEnd(end: string) {
    return new Date(Date.parse(end) - dayMilliseconds).toISOString().slice(0, 10);
  }

  function formatWideDecimal(value: string, options: Intl.NumberFormatOptions) {
    const [whole, fraction = ''] = value.split('.');
    const formatter = new Intl.NumberFormat(locale, options);
    const integral = BigInt(whole);
    if (!fraction) return formatter.format(integral);

    // Preserve the sign of nonzero fractions whose integral part is zero.
    const useSignProbe = integral === 0n && /[1-9]/.test(fraction);
    const parts = formatter.formatToParts(useSignProbe ? (whole.startsWith('-') ? -1n : 1n) : integral);
    const lastInteger = parts.findLastIndex(part => part.type === 'integer');
    const digits = new Intl.NumberFormat(locale, { useGrouping: false });
    const decimal = digits.formatToParts(0.5).find(part => part.type === 'decimal')!.value;
    const padded = fraction.padEnd(formatter.resolvedOptions().minimumFractionDigits ?? 0, '0');
    const localizedFraction = Array.from(padded, digit => digits.format(Number(digit))).join('');
    return parts.map((part, index) => {
      if (index === lastInteger) return (useSignProbe ? digits.format(0) : part.value) + decimal + localizedFraction;
      return part.type === 'decimal' || part.type === 'fraction' ? '' : part.value;
    }).join('');
  }

  function amount(value: string, currency: string, signed = false) {
    const fractionDigits = value.split('.')[1]?.length ?? 0;
    const options = {
      style: 'currency', currency, currencyDisplay: 'code', signDisplay: signed ? 'exceptZero' : 'auto',
      maximumFractionDigits: Math.min(100, Math.max(3, fractionDigits))
    } as const;
    return Number.isFinite(Number(value)) && fractionDigits <= 100
      ? formatNumber(locale, value, options)
      : formatWideDecimal(value, options);
  }

  function percentage(ratio: string | null) {
    if (ratio === null) return t(locale, 'common.unavailable');
    const options = { signDisplay: 'exceptZero', maximumFractionDigits: 2 } as const;
    if (Number.isFinite(Number(ratio) * 100)) {
      return formatNumber(locale, ratio, { ...options, style: 'percent' });
    }
    // Move the decimal point without converting the ratio to a floating-point value.
    const [whole, fraction = ''] = ratio.split('.');
    const scaled = whole + fraction.slice(0, 2).padEnd(2, '0') + '.' + fraction.slice(2);
    return formatWideDecimal(scaled, { ...options, style: 'unit', unit: 'percent', unitDisplay: 'narrow' });
  }

  function coverage(observed: number, window: Window) {
    const total = (Date.parse(window.end) - Date.parse(window.start)) / dayMilliseconds;
    return formatNumber(locale, observed) + ' / ' + formatNumber(locale, total);
  }
</script>

{#snippet dates(window: Window)}
  {@const start = window.start.slice(0, 10)}
  {@const end = inclusiveEnd(window.end)}
  <time datetime={start}>{formatCalendarDate(locale, start)}</time>
  {#if end !== start}
    <span aria-hidden="true"> – </span>
    <time datetime={end}>{formatCalendarDate(locale, end)}</time>
  {/if}
{/snippet}

{#snippet range(scenario: ScenarioRange)}
  <span class="secondary">{t(locale, 'forecast.scenarioRange')} ·
    {t(locale, 'forecast.rangeAmounts', {
      low: amount(scenario.low.amount, scenario.low.currency),
      high: amount(scenario.high.amount, scenario.high.currency)
    })}
  </span>
{/snippet}

<div class="month-grid">
  <section class="panel" id="dashboard-month-comparison" aria-labelledby="dashboard-month-comparison-title"
    data-comparison-state={comparison ? 'ready' : 'unavailable'}>
    <header class="panel-heading">
      <div>
        <h2 id="dashboard-month-comparison-title">{t(locale, 'dashboard.monthComparison')}</h2>
        <p>{t(locale, 'costChanges.description')}</p>
      </div>
    </header>
    {#if comparison === null}
      <p class="panel-empty" role="status">{t(locale, 'dashboard.comparisonUnavailable')}</p>
    {:else}
      {#each comparison as report (report.provider)}
        {@const name = providerName(locale, report.provider)}
        <div class="month-group" data-comparison-provider={report.provider} data-comparison-state={report.state}>
          <div class="group-heading">
            <div>
              <h3>{name}</h3>
              {#if report.connection}
                <a class="secondary" href={'/connections/' + encodeURIComponent(report.connection.id)}>{report.connection.label}</a>
              {/if}
            </div>
            <a href={'/costs/changes?' + new URLSearchParams({ provider: report.provider, period: 'monthToDate' })}
              aria-label={t(locale, 'costChanges.title') + ' · ' + name}>
              {t(locale, 'costChanges.title')}
            </a>
          </div>
          {#if report.windows}
            <dl class="fact-grid period">
              <div>
                <dt>{t(locale, 'costChanges.current')}</dt>
                <dd>{@render dates(report.windows.current)}</dd>
              </div>
              <div>
                <dt>{t(locale, 'costChanges.previous')}</dt>
                <dd>{@render dates(report.windows.previous)}</dd>
              </div>
            </dl>
          {/if}
          {#if report.state !== 'ready'}
            <p class="secondary">{t(locale, comparisonStates[report.state])}</p>
          {/if}
          {#if report.comparisons.length}
            <ul class="month-items">
              {#each report.comparisons as row (row.currency)}
                {@const trendLabel = t(locale, 'dashboard.comparisonDailyTrend', { currency: row.currency })}
                <li class="month-item" data-comparison-currency={row.currency} data-comparison-delta={row.delta}>
                  <h4>{row.currency}</h4>
                  <dl class="fact-grid figures">
                    <div><dt>{t(locale, 'costChanges.current')}</dt><dd>{amount(row.current, row.currency)}</dd></div>
                    <div><dt>{t(locale, 'costChanges.previous')}</dt><dd>{amount(row.previous, row.currency)}</dd></div>
                    <div><dt>{t(locale, 'metric.delta')}</dt><dd>{amount(row.delta, row.currency, true)}</dd></div>
                    <div>
                      <dt>{t(locale, 'dashboard.comparisonRelativeChange')}</dt>
                      <dd>{percentage(row.relativeChange)}</dd>
                    </div>
                  </dl>
                  {#if row.samples.length}
                    <MetricTimeSeries {locale} timeZone={calendarTimeZone} label={trendLabel} disclosureLabel={trendLabel}
                      mode="line" grain="daily"
                      samples={row.samples.map(sample => ({ at: sample.date, calendarDate: true, value: sample.amount }))}
                      formatValue={(value) => amount(value, row.currency)}
                      formatAxisValue={(value) => formatNumber(locale, value, { maximumSignificantDigits: 3 })} />
                  {:else}
                    <p class="secondary">{t(locale, 'dashboard.comparisonTrendLimited')}</p>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
          {#if report.windows && report.gaps.length}
            {@const { current, previous } = report.windows}
            <details class="coverage" open>
              <summary>{t(locale, 'costChanges.coverage')}</summary>
              <p class="secondary">{t(locale, 'costChanges.coverageHelp')}</p>
              <ul class="gap-list">
                {#each report.gaps as gap (gap.currency)}
                  <li data-comparison-gap-currency={gap.currency}>
                    <h4>{gap.currency}</h4>
                    <dl class="fact-grid">
                      <div><dt>{t(locale, 'costChanges.current')}</dt><dd>{coverage(gap.currentObservedDays, current)}</dd></div>
                      <div><dt>{t(locale, 'costChanges.previous')}</dt><dd>{coverage(gap.previousObservedDays, previous)}</dd></div>
                    </dl>
                  </li>
                {/each}
              </ul>
            </details>
          {/if}
          {#if report.more}<p class="secondary">{t(locale, 'dashboard.moreInReport')}</p>{/if}
        </div>
      {:else}
        <p class="panel-empty">{t(locale, 'dashboard.comparisonNoSources', {
          oci: providerName(locale, 'oci'), anthropic: providerName(locale, 'anthropic')
        })}</p>
      {/each}
    {/if}
  </section>

  <section class="panel" id="dashboard-month-forecast" aria-labelledby="dashboard-month-forecast-title"
    data-forecast-state={forecast ? 'ready' : 'unavailable'}>
    <header class="panel-heading">
      <div>
        <h2 id="dashboard-month-forecast-title">{t(locale, 'dashboard.monthEndForecast')}</h2>
        {#if forecast}
          <p><time datetime={forecast.periodStart.slice(0, 7)}>{monthFormat.format(Date.parse(forecast.periodStart))}</time>
            · {calendarTimeZone}</p>
        {/if}
      </div>
      <a href="/costs#forecast-title">{t(locale, 'forecast.details')}</a>
    </header>
    {#if forecast === null}
      <p class="panel-empty" role="status">{t(locale, 'dashboard.forecastUnavailable')}</p>
    {:else}
      <div class="month-group">
        {#if forecast.truncated}
          <p class="secondary">{t(locale, 'forecast.tooMany')}</p>
        {:else if !forecast.rows.length}
          <p class="secondary">{t(locale, 'forecast.empty')}</p>
        {:else}
          {#if forecast.rows.some(row => row.fixedCosts?.billed)}
            <p class="secondary">{t(locale, 'contracts.forecastHelp')}</p>
          {/if}
          <ul class="month-items">
            {#each forecast.rows as row (JSON.stringify([row.connectionId, row.currency]))}
              {@const lastDay = inclusiveEnd(row.observedThrough)}
              {@const combined = row.fixedCosts?.monthEndTotal}
              <li class="month-item" data-forecast-provider={row.providerId} data-forecast-connection={row.connectionId}
                data-forecast-currency={row.currency}>
                <div class="group-heading">
                  <div>
                    <a class="record-name" href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a>
                    <p class="secondary">{providerName(locale, row.providerId)}</p>
                  </div>
                  <strong>{row.currency}</strong>
                </div>
                <dl class="fact-grid figures">
                  <div>
                    <dt>{t(locale, 'dashboard.forecastVariable')}</dt>
                    <dd>
                      {row.forecast ? amount(row.forecast.amount, row.forecast.currency) : t(locale, forecastReasons[row.reason])}
                      {#if row.scenarioRange}{@render range(row.scenarioRange)}{/if}
                    </dd>
                  </div>
                  {#if row.fixedCosts}
                    <div>
                      <dt>{t(locale, 'dashboard.forecastCombined')}</dt>
                      <dd data-forecast-combined={combined?.amount}>
                        {combined ? amount(combined.amount, combined.currency)
                          : t(locale, row.fixedCosts.unresolved ? 'contracts.review' : 'common.unavailable')}
                        {#if row.fixedCosts.scenarioRange}{@render range(row.fixedCosts.scenarioRange)}{/if}
                        {#if row.fixedCosts.billed}
                          <span class="secondary">{t(locale, 'contracts.billed')} ·
                            {amount(row.fixedCosts.billed.amount, row.fixedCosts.billed.currency)}</span>
                        {/if}
                        {#if row.fixedCosts.scheduled}
                          <span class="secondary">{t(locale, 'contracts.scheduled')} ·
                            {amount(row.fixedCosts.scheduled.amount, row.fixedCosts.scheduled.currency)}</span>
                        {/if}
                      </dd>
                    </div>
                  {/if}
                </dl>
                <p class="secondary">
                  {t(locale, 'forecast.observedThrough')} · <time datetime={lastDay}>{formatCalendarDate(locale, lastDay)}</time>
                  · {t(locale, 'metric.days')} {formatNumber(locale, row.observedDays)}
                </p>
                <p class="secondary">
                  {t(locale, 'common.updated')} ·
                  <time datetime={row.lastObservedAt}>{formatDateTime(locale, calendarTimeZone, row.lastObservedAt)}</time>
                </p>
              </li>
            {/each}
          </ul>
          {#if forecast.more}<p class="secondary">{t(locale, 'dashboard.moreInReport')}</p>{/if}
        {/if}
      </div>
    {/if}
    <div class="month-group">
      <div class="group-heading">
        <h3>{t(locale, 'contracts.cashSchedule')}</h3>
        <a href="/costs/contracts">{t(locale, 'contracts.title')}</a>
      </div>
      {#if forecast}
        {#if forecast.fixed.truncated}
          <p class="secondary">{t(locale, 'contracts.truncated')}</p>
        {:else if !forecast.fixed.totals.length}
          <p class="secondary">{t(locale, 'contracts.noRenewals')}</p>
        {:else}
          <p class="secondary">{t(locale, 'dashboard.fixedCostsScope')}</p>
          <ul class="month-items">
            {#each forecast.fixed.totals as total (total.currency)}
              <li class="month-item" data-forecast-fixed-currency={total.currency}>
                <h4>{total.currency}</h4>
                <dl class="fact-grid figures">
                  <div>
                    <dt>{t(locale, 'contracts.billed')}</dt>
                    <dd>{amount(total.billed.amount, total.currency)}</dd>
                  </div>
                  <div>
                    <dt>{t(locale, 'contracts.scheduled')}</dt>
                    <dd>{amount(total.scheduled.amount, total.currency)}</dd>
                  </div>
                  <div>
                    <dt>{t(locale, 'dashboard.fixedCostsUnresolved')}</dt>
                    <dd>{formatNumber(locale, total.unresolved)}</dd>
                  </div>
                </dl>
              </li>
            {/each}
          </ul>
          {#if forecast.fixed.more}<p class="secondary">{t(locale, 'dashboard.moreInReport')}</p>{/if}
        {/if}
      {/if}
    </div>
  </section>
</div>

<style>
  .month-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: start;
    gap: .8rem;
  }
  .month-group { padding: .85rem 1rem; display: grid; gap: .65rem; overflow-wrap: anywhere; }
  .month-group + .month-group { border-block-start: 1px solid var(--border); }
  .group-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: .25rem .75rem;
  }
  .group-heading a { font-size: .85rem; }
  h3 { font-size: .95rem; font-weight: 650; }
  h4 { font-size: .85rem; font-weight: 650; }
  .secondary { display: block; color: var(--text-muted); font-size: .8125rem; font-weight: 400; }
  .month-items, .gap-list { display: grid; gap: .55rem; list-style: none; padding: 0; }
  .month-item {
    padding: .65rem .75rem;
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow-wrap: anywhere;
  }
  .fact-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
    gap: .4rem .75rem;
    font-size: .85rem;
  }
  .fact-grid dt { color: var(--text-muted); font-size: .78rem; }
  .fact-grid dd { margin: 0; font-variant-numeric: tabular-nums; }
  .period { font-size: .8125rem; }
  .figures { margin-block: .35rem; font-weight: 600; }
  .coverage {
    padding: .35rem .75rem .55rem;
    border-radius: 8px;
    background: var(--surface-muted);
  }
  .coverage summary { color: var(--warning); cursor: pointer; font-size: .85rem; font-weight: 650; }
  .gap-list { margin-block-start: .35rem; }
  .gap-list li { padding-block-start: .35rem; border-block-start: 1px solid var(--border); }
  @media (max-width: 1040px) {
    .month-grid { grid-template-columns: minmax(0, 1fr); }
  }
</style>
