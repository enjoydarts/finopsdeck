<script lang="ts">
  import { exactNumberFormatter, formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { metricName, providerName } from '$lib/ui/measurements';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import type { PageData } from './$types';

  let { report, locale, ociDetails }: {report: NonNullable<PageData['scopedSpend']>; locale: Locale; ociDetails: boolean} = $props();

  const comparison = $derived(report.comparison);

  const comparisonReasons = {
    missing_days: 'costChanges.coverage',
    different_currency: 'overviewSpend.comparisonCurrencyMismatch',
    ambiguous_scope: 'costChanges.ambiguous',
    too_many: 'costChanges.tooMany',
    source_unavailable: 'costChanges.unavailable'
  } as const;

  function percentage(ratio: string) {
    const options = { signDisplay: 'exceptZero', maximumFractionDigits: 2 } as const;
    if (Number.isFinite(Number(ratio) * 100)) {
      return formatNumber(locale, ratio, { ...options, style: 'percent' });
    }
    // Move the decimal point without converting the ratio to a floating-point value.
    const [whole, fraction = ''] = ratio.split('.');
    const scaled = BigInt(whole + fraction.slice(0, 2).padEnd(2, '0'));
    const remainder = fraction.slice(2);
    const formatter = new Intl.NumberFormat(locale, {
      ...options, style: 'unit', unit: 'percent', unitDisplay: 'narrow', minimumFractionDigits: remainder.length
    });
    return formatter.formatToParts(scaled)
      .map(part => part.type === 'fraction' ? remainder.replace(/\d/g, digit => formatNumber(locale, digit)) : part.value)
      .join('');
  }

  const stateMessages = {
    unavailable: 'overviewSpend.unavailable',
    choose_connection: 'overviewSpend.chooseConnection',
    no_connection: 'overviewSpend.noConnection',
    unsupported_source: 'overviewSpend.unsupportedSource',
    unsupported_section: 'overviewSpend.unsupportedSection',
    invalid_range: 'overviewSpend.invalidRange',
    window_too_long: 'overviewSpend.windowTooLong',
    no_complete_days: 'overviewSpend.noCompleteDays',
    missing_currency: 'overviewSpend.missingCurrency',
    too_many: 'overviewSpend.tooMany',
    ambiguous_scope: 'overviewSpend.ambiguousScope'
  } as const;
</script>

{#snippet calendarDate(date: string)}
  <time datetime={date}>{formatCalendarDate(locale, date)}</time>
{/snippet}

{#snippet dateList(dates: string[], key: 'overviewSpend.missingDates' | 'overviewSpend.pendingDates')}
  {#if dates.length}
    <details class="date-list">
      <summary>{t(locale, key, {count: formatNumber(locale, dates.length)})}</summary>
      <ul>
        {#each dates as date (date)}
          <li>{@render calendarDate(date)}</li>
        {/each}
      </ul>
    </details>
  {/if}
{/snippet}

<section class="panel scoped-spend" id="overview-scoped-spend" data-overview-spend-state={report.state}
  aria-labelledby="overview-scoped-spend-title">
  <header class="panel-heading">
    <div>
      <h2 id="overview-scoped-spend-title">{t(locale, 'overviewSpend.title')}</h2>
      {#if report.providerId || report.connection}
        <p>
          {#if report.providerId}{providerName(locale, report.providerId)}{/if}
          {#if report.providerId && report.connection} · {/if}
          {#if report.connection}
            <a href={'/connections/' + encodeURIComponent(report.connection.id)}>{report.connection.label}</a>
          {/if}
        </p>
      {/if}
      {#if report.project}
        <p>{t(locale, 'overviewSpend.projectScope', {project: report.project.name})}</p>
      {/if}
      {#if report.productMetricId && report.providerId}
        <p>{metricName(locale, {providerId: report.providerId, metricId: report.productMetricId})}</p>
      {/if}
      {#if report.window}
        <p>{@render calendarDate(report.window.from)} – {@render calendarDate(report.window.to)} · {report.window.timeZone}</p>
      {/if}
    </div>
    {#if report.basis}
      <span class="tag tag-neutral">{t(locale, report.basis === 'billed' ? 'providerDashboard.billed' : 'providerDashboard.reported')}</span>
    {/if}
  </header>
  {#if report.state !== 'ready' && report.state !== 'partial'}
    <p class="panel-empty">{t(locale, stateMessages[report.state])}</p>
  {/if}
  {#if report.allocationGapDays}
    <p class="panel-note">{t(locale, 'businessCost.allocationGaps', {count: formatNumber(locale, report.allocationGapDays)})}</p>
  {/if}
  {#if report.series.length}
    <ul class="currency-series">
      {#each report.series as series (series.currency)}
        {@const money = exactNumberFormatter(locale, series.currency)}
        {@const trendLabel = t(locale, 'dashboard.comparisonDailyTrend', {currency: series.currency})}
        <li data-overview-spend-currency={series.currency}>
          <h3>{series.currency}</h3>
          <dl class="figures">
            <div>
              <dt>{t(locale, 'overviewSpend.periodTotal')}</dt>
              {#if series.total === null}
                <dd class="unavailable">{t(locale, 'common.unavailable')}</dd>
              {:else}
                <dd class="amount" data-overview-spend-total={series.total}>{money(series.total)}</dd>
              {/if}
            </div>
            {#if series.total === null && series.observedTotal !== null}
              <div>
                <dt>{t(locale, 'overviewSpend.observedSubtotal')}</dt>
                <dd class="amount" data-overview-spend-observed-total={series.observedTotal}>{money(series.observedTotal)}</dd>
              </div>
            {/if}
          </dl>
          <p class="evidence">
            {t(locale, 'overviewSpend.observedDays', {
              observed: formatNumber(locale, series.observedDays),
              total: formatNumber(locale, series.observedDays + series.missingDates.length + series.pendingDates.length)
            })}
            {#if series.lastObservedAt && report.window}
              · {t(locale, 'overviewSpend.latestEvidence')}
              <time datetime={series.lastObservedAt} title={series.lastObservedAt}>
                {formatDateTime(locale, report.window.timeZone, series.lastObservedAt)}
              </time>
            {/if}
          </p>
          {@render dateList(series.missingDates, 'overviewSpend.missingDates')}
          {@render dateList(series.pendingDates, 'overviewSpend.pendingDates')}
          {#if series.days.length && report.window}
            <MetricTimeSeries {locale} timeZone={report.window.timeZone} label={trendLabel}
              dateLabel={t(locale, 'overviewSpend.chargeDate')} mode="line" grain="daily"
              samples={series.days.map(day => ({at: day.date, calendarDate: true, value: day.amount}))}
              formatValue={money}
              formatAxisValue={(value) => formatNumber(locale, value, {maximumSignificantDigits: 3})} />
          {/if}
        </li>
      {/each}
    </ul>
  {:else if report.pendingDates?.length}
    <div class="report-pending-dates">
      {@render dateList(report.pendingDates, 'overviewSpend.pendingDates')}
    </div>
  {/if}
  {#if comparison}
    <section class="comparison" id="overview-spend-comparison" aria-labelledby="overview-spend-comparison-title"
      data-overview-spend-comparison-state={comparison.state}>
      <h3 id="overview-spend-comparison-title">{t(locale, 'overviewSpend.comparisonTitle')}</h3>
      <dl class="figures">
        <div data-overview-spend-comparison-window="current">
          <dt>{t(locale, 'costChanges.current')}</dt>
          <dd>{@render calendarDate(comparison.windows.current.from)} – {@render calendarDate(comparison.windows.current.to)}</dd>
        </div>
        <div data-overview-spend-comparison-window="previous">
          <dt>{t(locale, 'costChanges.previous')}</dt>
          <dd>{@render calendarDate(comparison.windows.previous.from)} – {@render calendarDate(comparison.windows.previous.to)}</dd>
        </div>
      </dl>
      {#if comparison.reason && !comparison.series.length}
        <p class="evidence" data-overview-spend-comparison-reason={comparison.reason}>
          {t(locale, comparisonReasons[comparison.reason])}
        </p>
      {/if}
      {#if comparison.series.length}
        <ul class="comparison-series">
          {#each comparison.series as series (series.currency)}
            {@const money = exactNumberFormatter(locale, series.currency)}
            {@const signedMoney = exactNumberFormatter(locale, series.currency, 'exceptZero')}
            <li data-overview-spend-comparison-currency={series.currency}>
              <h4>{series.currency}</h4>
              {#if series.reason}
                <p class="evidence" data-overview-spend-comparison-reason={series.reason}>
                  {t(locale, comparisonReasons[series.reason])}
                </p>
              {/if}
              <dl class="figures">
                <div>
                  <dt>{t(locale, 'costChanges.current')}</dt>
                  <dd data-overview-spend-comparison-current={series.current}>
                    {series.current === null ? t(locale, 'common.unavailable') : money(series.current)}
                    {@render dateList(series.currentMissingDates, 'overviewSpend.missingDates')}
                  </dd>
                </div>
                <div>
                  <dt>{t(locale, 'costChanges.previous')}</dt>
                  <dd data-overview-spend-comparison-previous={series.previous}>
                    {series.previous === null ? t(locale, 'common.unavailable') : money(series.previous)}
                    {@render dateList(series.previousMissingDates, 'overviewSpend.missingDates')}
                  </dd>
                </div>
                {#if series.delta !== null}
                  <div>
                    <dt>{t(locale, 'overviewSpend.comparisonAmountChange')}</dt>
                    <dd data-overview-spend-comparison-delta={series.delta}>{signedMoney(series.delta)}</dd>
                  </div>
                  <div>
                    <dt>{t(locale, 'dashboard.comparisonRelativeChange')}</dt>
                    <dd data-overview-spend-comparison-relative={series.relativeChange}>
                      {series.relativeChange === null
                        ? t(locale, 'overviewSpend.comparisonPositiveBaseline')
                        : percentage(series.relativeChange)}
                    </dd>
                  </div>
                {/if}
              </dl>
              {#if ociDetails && report.connection && series.delta !== null}
                {@const {currency} = series}
                {@const query = new URLSearchParams({provider:'oci', period:'monthToDate', currency, dimension:'services',
                  connectionId:report.connection.id})}
                <a href={'/costs/changes?' + query + '#cost-change-' + currency + '-services'} data-oci-comparison-detail>
                  {t(locale, 'costChanges.services')}
                </a>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}
</section>

<style>
  .scoped-spend {
    margin-block-end: 1rem;
    scroll-margin-block-start: 1rem;
  }

  .panel-heading {
    flex-wrap: wrap;
  }

  .panel-heading > div,
  .amount {
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }

  .currency-series {
    display: grid;
    gap: 1rem;
    padding: 1rem;
    margin: 0;
    list-style: none;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr));
  }

  .currency-series > li {
    min-inline-size: 0;
    padding: 0.85rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }

  .comparison {
    padding: 1rem;
    border-block-start: 1px solid var(--border);
  }

  .comparison-series {
    margin-block: 0.85rem 0;
    padding: 0;
    list-style: none;
  }

  .comparison-series > li {
    padding-block: 0.65rem;
    border-block-start: 1px solid var(--border);
  }

  .comparison-series > li:last-child {
    padding-block-end: 0;
  }

  .comparison-series dd {
    overflow-wrap: anywhere;
    font-variant-numeric: tabular-nums;
  }

  .report-pending-dates {
    padding-inline: 1.15rem;
    padding-block-end: 1.05rem;
  }

  .figures {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem 1.5rem;
    margin-block: 0.65rem;
  }

  dt, .evidence, .unavailable {
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  dd {
    margin: 0.2rem 0 0;
  }

  .amount {
    font-size: 1.25rem;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
  }

  .date-list {
    margin-block-start: 0.45rem;
    font-size: 0.85rem;
  }

  .date-list summary {
    cursor: pointer;
  }

  .date-list ul {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 1.25rem;
    padding-inline-start: 1.2rem;
    margin-block: 0.4rem 0;
  }
</style>
