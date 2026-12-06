<script lang="ts">
  import { exactNumberFormatter, formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { providerName } from '$lib/ui/measurements';
  import MonthForecastAccuracy from '$lib/ui/MonthForecastAccuracy.svelte';
  import type { PageData } from './$types';

  type Report = NonNullable<PageData['scopedForecast']>;
  let { report, locale }: { report: Report; locale: Locale } = $props();

  const states = {
    choose_connection: 'overviewForecast.chooseConnection',
    no_connection: 'overviewSpend.noConnection',
    unsupported_source: 'overviewForecast.unsupportedSource',
    unsupported_scope: 'overviewForecast.unsupportedScope',
    unsupported_period: 'overviewForecast.periodScope',
    missing_currency: 'overviewForecast.missingCurrency',
    waiting_for_period: 'overviewForecast.waiting',
    ambiguous_scope: 'overviewSpend.ambiguousScope',
    too_many: 'forecast.tooMany',
    unavailable: 'forecast.empty'
  } as const;
  const reasons = {
    projected: 'common.unavailable',
    insufficient_days: 'forecast.insufficient',
    incomplete_history: 'forecast.incomplete',
    mixed_currencies: 'overviewForecast.missingCurrency',
    stale_history: 'forecast.stale',
    adjustments_present: 'overviewForecast.adjustments'
  } as const;
  const sources = {
    aimlapi: { policy: 'forecast.aimlapiPolicy', eligibleDay: 'forecast.aimlapiExpectedDay',
      estimate: 'forecast.aimlapiModelCostEstimate' },
    anthropic: { policy: 'forecast.anthropicPolicy', eligibleDay: 'forecast.anthropicExpectedDay',
      estimate: 'forecast.reportedCostEstimate' },
    cloudflare: { policy: 'forecast.cloudflarePolicy', eligibleDay: 'forecast.cloudflareExpectedDay',
      estimate: 'forecast.meteredCostEstimate' },
    github: { policy: 'forecast.githubPolicy', eligibleDay: 'forecast.githubExpectedDay',
      estimate: 'forecast.githubNetUsageEstimate' },
    moonshot: { policy: 'forecast.moonshotPolicy', eligibleDay: 'forecast.moonshotExpectedDay',
      estimate: 'forecast.reportedCostEstimate' },
    oci: { policy: 'forecast.ociWaiting', eligibleDay: 'forecast.ociExpectedDay',
      estimate: 'forecast.reportedCostEstimate' },
    openai: { policy: 'forecast.openaiPolicy', eligibleDay: 'forecast.openaiExpectedDay',
      estimate: 'forecast.reportedCostEstimate' },
    openrouter: { policy: 'forecast.openrouterPolicy', eligibleDay: 'forecast.openrouterExpectedDay',
      estimate: 'forecast.openrouterCreditUsageEstimate' },
    vercel: { policy: 'forecast.vercelPolicy', eligibleDay: 'forecast.vercelExpectedDay',
      estimate: 'forecast.vercelBilledCostEstimate' }
  } as const;

  let period = $derived(report.reportingPeriod);
  let provider = $derived(report.providerId && Object.hasOwn(sources, report.providerId)
    ? report.providerId as keyof typeof sources : null);
  let source = $derived(provider ? sources[provider] : null);
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }));
  let historical = $derived(report.coverage?.lastMonthBacktests);

  function inclusiveEnd(end: string | null | undefined) {
    return end ? new Date(Date.parse(end.slice(0, 10)) - 86_400_000).toISOString().slice(0, 10) : null;
  }
</script>

<section class="panel" id="overview-scoped-forecast" aria-labelledby="overview-scoped-forecast-title"
  data-overview-forecast-state={report.state}
  data-overview-forecast-reason={report.state === 'ready' ? undefined : report.state}
  data-overview-forecast-provider={report.providerId} data-overview-forecast-connection={report.connection?.id}
  data-overview-forecast-time-zone={period?.timeZone} data-overview-forecast-period-start={period?.periodStart}
  data-overview-forecast-period-end={period?.periodEnd}>
  <header class="panel-heading">
    <div>
      <h2 id="overview-scoped-forecast-title">{t(locale, 'dashboard.monthEndForecast')}</h2>
      {#if report.providerId || report.connection}
        <p>
          {#if report.providerId}{providerName(locale, report.providerId)}{/if}
          {#if report.providerId && report.connection} · {/if}
          {#if report.connection}
            <a href={'/connections/' + encodeURIComponent(report.connection.id)}>{report.connection.label}</a>
          {/if}
        </p>
      {/if}
      {#if period}
        <p><time datetime={period.periodStart.slice(0, 7)}>{monthFormat.format(Date.parse(period.periodStart.slice(0, 10)))}</time>
          · {period.timeZone}</p>
      {/if}
    </div>
  </header>

  {#if report.state !== 'ready' && !report.rows.length}
    {@const eligibleDay = inclusiveEnd(report.coverage?.expectedThrough)}
    <div class="panel-empty" role="status">
      <p>{t(locale, states[report.state])}</p>
      {#if eligibleDay && source}
        <p class="secondary source-policy">{t(locale, source.eligibleDay)} ·
          <time datetime={eligibleDay}>{formatCalendarDate(locale, eligibleDay)}</time>
        </p>
      {/if}
    </div>
  {/if}
  {#if report.rows.length}
    <div class="forecast-content">
      <ul class="forecast-rows">
        {#each report.rows as row (row.currency)}
          {@const money = exactNumberFormatter(locale, row.currency)}
          {@const lastDay = row.observedDays ? inclusiveEnd(row.forecast ? row.modelObservedThrough : row.observedThrough) : null}
          {@const eligibleDay = row.forecast ? null : inclusiveEnd(row.modelObservedThrough)}
          {@const fixed = row.fixedCosts}
          <li class="forecast-row" data-overview-forecast-currency={row.currency}
            data-overview-forecast-reason={row.reason}
            data-overview-forecast-observed-through={lastDay}
            data-overview-forecast-observed-days={row.observedDays}
            data-overview-forecast-method={row.method}>
            <h3>{row.currency}</h3>
            <dl class="forecast-facts">
              {#if lastDay}
                <div>
                  <dt>{t(locale, 'forecast.observedThroughLocal')}</dt>
                  <dd><time datetime={lastDay}>{formatCalendarDate(locale, lastDay)}</time></dd>
                </div>
              {/if}
              {#if source && eligibleDay && eligibleDay !== lastDay}
                <div>
                  <dt>{t(locale, source.eligibleDay)}</dt>
                  <dd data-overview-forecast-eligible-through={eligibleDay}>
                    <time datetime={eligibleDay}>{formatCalendarDate(locale, eligibleDay)}</time>
                  </dd>
                </div>
              {/if}
              <div>
                <dt>{t(locale, 'overviewForecast.observedDays')}</dt>
                <dd>{formatNumber(locale, row.observedDays)}</dd>
              </div>
              {#if row.lastObservedAt}
                <div>
                  <dt>{t(locale, 'common.updated')}</dt>
                  <dd><time datetime={row.lastObservedAt}>{formatDateTime(locale, period?.timeZone ?? 'UTC', row.lastObservedAt)}</time></dd>
                </div>
              {/if}
            </dl>
            {#if row.observedSubtotal || row.forecast || row.estimatedRemainder}
              <dl class="forecast-facts forecast-amounts">
                {#if row.observedSubtotal}
                  <div>
                    <dt>{t(locale, provider === 'openrouter' ? 'costChanges.openRouterReportedSpend' : 'overviewSpend.observedSubtotal')}</dt>
                    <dd data-overview-forecast-actual={row.observedSubtotal.amount}>{money(row.observedSubtotal.amount)}</dd>
                  </div>
                {/if}
                {#if row.forecast && row.estimatedRemainder}
                  <div>
                    <dt>{t(locale, 'overviewForecast.estimatedRemaining')}</dt>
                    <dd data-overview-forecast-remaining={row.estimatedRemainder.amount}>{money(row.estimatedRemainder.amount)}</dd>
                  </div>
                {/if}
                {#if row.forecast}
                  <div>
                    <dt>{t(locale, source?.estimate ?? 'forecast.reportedCostEstimate')}</dt>
                    <dd class="estimate" data-overview-forecast-estimate={row.forecast.amount}>{money(row.forecast.amount)}</dd>
                  </div>
                {/if}
              </dl>
            {/if}
            {#if row.forecast}
              <p class="secondary">{t(locale, 'overviewForecast.runRate')}</p>
              {#if row.scenarioRange}
                {@const { low, high } = row.scenarioRange}
                <dl class="forecast-facts">
                  <div>
                    <dt>{t(locale, 'forecast.scenarioRange')}</dt>
                    <dd data-overview-forecast-low={low.amount} data-overview-forecast-high={high.amount}>
                      {t(locale, 'forecast.rangeAmounts', { low: money(low.amount), high: money(high.amount) })}
                    </dd>
                  </div>
                </dl>
                <p class="secondary">{t(locale, 'overviewForecast.rangeBasis')}</p>
              {/if}
              {#if row.backtest}
                <dl class="forecast-facts">
                  <div>
                    <dt>{t(locale, 'forecast.backtestError')}</dt>
                    <dd>{money(row.backtest.meanAbsoluteError.amount)} ·
                      {t(locale, 'forecast.backtestDays', { count: formatNumber(locale, row.backtest.scoredDays) })}
                    </dd>
                  </div>
                </dl>
              {/if}
              {#if fixed || row.fixedCostsUnavailable}
                <dl class="forecast-facts forecast-amounts">
                  {#if fixed?.monthEndTotal && fixed.billed && fixed.scheduled}
                    <div>
                      <dt>{t(locale, 'contracts.billed')}</dt>
                      <dd>{money(fixed.billed.amount)}</dd>
                    </div>
                    <div>
                      <dt>{t(locale, 'contracts.scheduled')}</dt>
                      <dd>{money(fixed.scheduled.amount)}</dd>
                    </div>
                  {/if}
                  <div>
                    <dt>{t(locale, 'dashboard.forecastCombined')}</dt>
                    <dd class={{ estimate: !!fixed?.monthEndTotal }} data-overview-forecast-combined={fixed?.monthEndTotal?.amount}>
                      {fixed?.monthEndTotal ? money(fixed.monthEndTotal.amount)
                        : t(locale, fixed?.unresolved ? 'contracts.review' : 'common.unavailable')}
                      {#if fixed?.scenarioRange}
                        {@const { low, high } = fixed.scenarioRange}
                        <span class="secondary combined-range" data-overview-forecast-combined-low={low.amount}
                          data-overview-forecast-combined-high={high.amount}>
                          {t(locale, 'forecast.scenarioRange')} ·
                          {t(locale, 'forecast.rangeAmounts', { low: money(low.amount), high: money(high.amount) })}
                        </span>
                      {/if}
                    </dd>
                  </div>
                </dl>
              {/if}
            {:else}
              <p class="secondary" role="status">{t(locale, reasons[row.reason])}</p>
            {/if}
          </li>
        {/each}
      </ul>
      {#if source}
        <p class="secondary source-policy">
          {#if provider === 'vercel'}{t(locale, 'scheduledReports.costSourceVercel')} · {/if}
          {t(locale, source.policy)}
        </p>
      {/if}
    </div>
  {/if}
  {#if provider && historical?.length}
    <div class="forecast-content forecast-accuracy">
      <MonthForecastAccuracy {locale} {provider} backtests={historical} />
    </div>
  {/if}
</section>

<style>
  .panel-heading { overflow-wrap: anywhere; }
  .forecast-content { padding: 0.85rem 1rem; }
  .forecast-accuracy { padding-block-start: 0; }
  .forecast-rows { display: grid; gap: 0.65rem; margin: 0; padding: 0; list-style: none; }
  .forecast-row {
    display: grid;
    gap: 0.5rem;
    min-inline-size: 0;
    padding: 0.7rem 0.8rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow-wrap: anywhere;
  }
  h3 { font-size: 0.95rem; font-weight: 650; }
  .forecast-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
    gap: 0.55rem 0.85rem;
    margin: 0;
  }
  .forecast-amounts { padding-block-start: 0.5rem; border-block-start: 1px solid var(--border); }
  dt, .secondary { color: var(--text-muted); font-size: 0.8125rem; }
  dd { margin: 0.15rem 0 0; font-variant-numeric: tabular-nums; }
  .estimate { font-weight: 650; }
  .combined-range { display: block; font-weight: 400; }
  .source-policy { margin-block-start: 0.65rem; }
</style>
