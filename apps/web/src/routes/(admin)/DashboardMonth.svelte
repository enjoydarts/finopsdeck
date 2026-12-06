<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { metricName, providerName } from '$lib/ui/measurements';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import AimlapiForecastCoverage from '$lib/ui/AimlapiForecastCoverage.svelte';
  import MonthForecastAccuracy from '$lib/ui/MonthForecastAccuracy.svelte';
  import CloudflareNativeCycleForecast from '$lib/ui/CloudflareNativeCycleForecast.svelte';
  import VercelForecastCoverage from '$lib/ui/VercelForecastCoverage.svelte';
  import { vercelProductSku } from '$lib/vercel-product-id';
  import type { DashboardCostComparisonReport } from '$lib/server/cost-changes';
  import type { DashboardForecastReport } from '$lib/server/fixed-cost-forecast';

  let { locale, comparison, forecast, breakdownRequested, attentionExpanded, vercelScope, aimlapiScope }: {
    locale: Locale;
    comparison: DashboardCostComparisonReport[] | null;
    forecast: DashboardForecastReport | null;
    breakdownRequested: boolean;
    attentionExpanded: boolean;
    vercelScope: { selected?: string; invalid: boolean };
    aimlapiScope: { selected?: string; invalid: boolean };
  } = $props();

  const calendarTimeZone = 'UTC';
  const dayMilliseconds = 86_400_000;
  const comparisonStates = {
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
    stale_history: 'forecast.stale',
    adjustments_present: 'forecast.openrouterAdjustments'
  } as const;
  const ociForecastStates = {
    ambiguous_scope: 'forecast.ociAmbiguous',
    waiting_for_period: 'forecast.ociWaiting',
    unavailable: 'forecast.ociUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const openaiForecastStates = {
    ambiguous_scope: 'forecast.openaiAmbiguous',
    waiting_for_period: 'forecast.openaiPolicy',
    unavailable: 'forecast.openaiUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const anthropicForecastStates = {
    ambiguous_scope: 'forecast.anthropicAmbiguous',
    waiting_for_period: 'forecast.anthropicPolicy',
    unavailable: 'forecast.anthropicUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const cloudflareForecastStates = {
    ambiguous_scope: 'forecast.cloudflareAmbiguous',
    unavailable: 'forecast.cloudflareUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const moonshotForecastStates = {
    ambiguous_scope: 'forecast.moonshotAmbiguous',
    waiting_for_period: 'forecast.moonshotWaiting',
    unavailable: 'forecast.moonshotUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const githubForecastStates = {
    ambiguous_scope: 'forecast.githubAmbiguous',
    waiting_for_period: 'forecast.githubWaiting',
    unavailable: 'forecast.githubUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const openrouterForecastStates = {
    ambiguous_scope: 'forecast.openrouterAmbiguous',
    waiting_for_period: 'forecast.openrouterWaiting',
    unavailable: 'forecast.openrouterUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const forecastMethodKeys = {
    utc_daily_usage_run_rate: 'dashboard.forecastVariable',
    utc_daily_reported_cost_run_rate: 'forecast.reportedCostEstimate',
    utc_daily_metered_cost_run_rate: 'forecast.meteredCostEstimate',
    shanghai_daily_reported_cost_run_rate: 'forecast.reportedCostEstimate',
    pacific_daily_billed_cost_run_rate: 'forecast.vercelBilledCostEstimate'
  } as const;
  const breakdownDimensions = ['services', 'projects'] as const;
  const breakdownLabels = {
    services: ['costChanges.services', 'costChanges.service', 'costChanges.residual'],
    projects: ['dashboard.breakdownProjects', 'projects.project', 'projects.unassigned']
  } as const;
  const breakdownStates = {
    unavailable: 'dashboard.breakdownUnavailable',
    unsupported: 'dashboard.breakdownUnsupported',
    too_many: 'dashboard.breakdownTooMany'
  } as const;
  const limitedBreakdown = { state: 'too_many' } as const;
  const unsupportedBreakdown = { state: 'unsupported' } as const;
  let canShowBreakdown = $derived(comparison?.some(report => report.state === 'ready' && report.comparisons.length));
  let breakdownToggle = $derived.by(() => {
    const params = new URLSearchParams();
    if (attentionExpanded) params.set('attention', 'all');
    if (!breakdownRequested) params.set('breakdown', 'all');
    if (vercelScope.selected) params.set('vercelForecastConnection', vercelScope.selected);
    if (aimlapiScope.selected) params.set('aimlapiForecastConnection', aimlapiScope.selected);
    return '/' + (params.size ? '?' + params : '') + '#dashboard-month-comparison';
  });
  let forecastDetailsHref = $derived.by(() => {
    const query = new URLSearchParams();
    if (vercelScope.selected) query.set('vercelForecastConnection', vercelScope.selected);
    if (aimlapiScope.selected) query.set('aimlapiForecastConnection', aimlapiScope.selected);
    const fragment = vercelScope.selected ? '#vercel-forecast-scope'
      : aimlapiScope.selected ? '#aimlapi-forecast-scope' : '#forecast-title';
    return '/costs' + (query.size ? '?' + query : '') + fragment;
  });
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: calendarTimeZone }));
  let currencyList = $derived(new Intl.ListFormat(locale));
  const formattedDates = (dates: string[]) => currencyList.format(dates.map(date => formatCalendarDate(locale, date)));
  let showUtcForecastPeriod = $derived(forecast && ((forecast.moonshotCoverage.state === 'no_connection' &&
    forecast.vercelCoverage.state === 'no_connection') ||
    [forecast.ociCoverage, forecast.openaiCoverage, forecast.anthropicCoverage, forecast.cloudflareCoverage,
      forecast.githubCoverage, forecast.openrouterCoverage, forecast.aimlapiCoverage]
      .some(coverage => coverage.state !== 'no_connection') ||
    forecast.rows.some(row => !row.reportingPeriod)));
  type Window = NonNullable<DashboardCostComparisonReport['windows']>['current'];
  type Dimension = (typeof breakdownDimensions)[number];
  type Breakdown = NonNullable<DashboardCostComparisonReport['breakdowns']>[string][Dimension];
  type BreakdownAmounts = Extract<Breakdown, { state: 'ready' }>['residual'];
  type ForecastRow = DashboardForecastReport['rows'][number];
  type ReportingPeriod = NonNullable<ForecastRow['reportingPeriod']>;
  type ScenarioRange = NonNullable<ForecastRow['scenarioRange']>;

  function anthropicForecastHref(connectionId?: string) {
    const query = new URLSearchParams();
    if (connectionId) query.set('anthropicForecastConnection', connectionId);
    if (vercelScope.selected) query.set('vercelForecastConnection', vercelScope.selected);
    if (aimlapiScope.selected) query.set('aimlapiForecastConnection', aimlapiScope.selected);
    return '/costs' + (query.size ? '?' + query : '') + '#anthropic-forecast-scope';
  }

  function costsHref(report: DashboardCostComparisonReport, scope?: { dimension: Dimension; currency: string }) {
    const query = new URLSearchParams({ provider: report.provider, period: 'monthToDate', ...scope });
    if (report.connection && (report.provider === 'oci' || report.provider === 'cloudflare' || report.provider === 'openai' ||
      report.provider === 'github' || report.provider === 'openrouter' || report.provider === 'moonshot' ||
      report.provider === 'vercel' || report.provider === 'aimlapi')) {
      query.set('connectionId', report.connection.id);
    }
    return '/costs/changes?' + query;
  }

  function providerSourceHref(provider: 'openai' | 'moonshot' | 'vercel', connectionId: string, from?: string, through?: string) {
    const query = new URLSearchParams({ connection: connectionId });
    if (from && through) {
      query.set('from', from.slice(0, 10));
      query.set('to', inclusiveEnd(through));
    }
    if (provider === 'moonshot' || provider === 'vercel') query.set('section', 'billing');
    return '/dashboards/' + provider + '?' + query;
  }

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

{#snippet reportingPeriod(period: ReportingPeriod)}
  {@render dates({start: period.periodStart, end: period.periodEnd})} · {period.timeZone}
{/snippet}

{#snippet range(scenario: ScenarioRange)}
  <span class="secondary">{t(locale, 'forecast.scenarioRange')} ·
    {t(locale, 'forecast.rangeAmounts', {
      low: amount(scenario.low.amount, scenario.low.currency),
      high: amount(scenario.high.amount, scenario.high.currency)
    })}
  </span>
{/snippet}

{#snippet breakdownAmounts(row: BreakdownAmounts, currency: string)}
  <td>{amount(row.current, currency)}</td>
  <td>{amount(row.previous, currency)}</td>
  <td class="breakdown-change">{amount(row.delta, currency, true)}</td>
{/snippet}

{#snippet breakdown(report: DashboardCostComparisonReport, currency: string, dimension: Dimension)}
  {@const openaiServices = report.provider === 'openai' && dimension === 'services'}
  {@const group = report.breakdowns?.[currency]?.[dimension] ??
    (openaiServices || report.provider === 'anthropic' && dimension === 'services' ? unsupportedBreakdown : limitedBreakdown)}
  {@const cloudflareProducts = report.provider === 'cloudflare' && dimension === 'services'}
  {@const githubProducts = report.provider === 'github' && dimension === 'services'}
  {@const moonshotProducts = report.provider === 'moonshot' && dimension === 'services'}
  {@const vercelProducts = report.provider === 'vercel' && dimension === 'services'}
  {@const openRouterProviders = report.provider === 'openrouter' && dimension === 'services'}
  {@const productBreakdown = cloudflareProducts || githubProducts || moonshotProducts || vercelProducts}
  {@const [heading, name, remainder] = openRouterProviders
    ? ['costChanges.openRouterProviders', 'costChanges.openRouterProvider', 'costChanges.residual'] as const
    : productBreakdown ? ['providerDashboard.billingProducts', 'costChanges.product', 'costChanges.residual'] as const
      : breakdownLabels[dimension]}
  {@const headingId = 'overview-breakdown-' + report.provider + '-' + currency + '-' + dimension}
  {@const costsTarget = group.state === 'unsupported' ? costsHref(report)
    : costsHref(report, { dimension, currency }) + '#cost-change-' + currency + '-' + dimension}
  <section class="breakdown" aria-labelledby={headingId}
    data-overview-breakdown={dimension} data-overview-breakdown-state={group.state}
    data-moonshot-product-coverage={moonshotProducts ? group.state === 'ready' ? 'complete' : group.state : undefined}>
    <div class="group-heading">
      <h5 id={headingId}>{t(locale, heading)}</h5>
      <div class="breakdown-links">
        <a href={costsTarget} data-sveltekit-preload-data="false"
          aria-label={t(locale, 'costChanges.title') + ' · ' + t(locale, heading) + ' · ' + currency}>
          {t(locale, 'costChanges.title')}
        </a>
        {#if dimension === 'projects'}
          <a href="/projects">{t(locale, 'projects.title')}</a>
        {/if}
      </div>
    </div>
    {#if moonshotProducts && group.state === 'ready' && !group.items.length && !group.other}
      <p class="secondary" data-moonshot-product-zero>{t(locale, 'costChanges.moonshotProductZero')}</p>
    {:else if group.state === 'ready'}
      {#if report.provider === 'vercel' && dimension === 'projects'}
        <p class="secondary">{t(locale, 'costChanges.vercelProjectHelp')}</p>
      {/if}
      <table class="breakdown-table" aria-labelledby={headingId}>
        <thead>
          <tr>
            <th scope="col">{t(locale, name)}</th>
            <th scope="col">{t(locale, 'costChanges.current')}</th>
            <th scope="col">{t(locale, 'costChanges.previous')}</th>
            <th scope="col">{t(locale, 'metric.delta')}</th>
          </tr>
        </thead>
        <tbody>
          {#each group.items as item (item.id)}
            <tr data-overview-breakdown-item={item.id} data-overview-breakdown-delta={item.delta}>
              <th scope="row">
                {cloudflareProducts ? metricName(locale, { providerId: report.provider, metricId: item.id }) : item.label}
                {#if vercelProducts}
                  <bdi class="table-secondary" data-vercel-billing-identity>{vercelProductSku(item.id)}</bdi>
                {/if}
              </th>
              {@render breakdownAmounts(item, currency)}
            </tr>
          {/each}
          {#if group.other}
            <tr data-overview-breakdown-remainder="other" data-overview-breakdown-delta={group.other.delta}>
              <th scope="row">{t(locale, 'dashboard.breakdownOther')}</th>
              {@render breakdownAmounts(group.other, currency)}
            </tr>
          {/if}
          {#if !moonshotProducts || group.residual.current !== '0' || group.residual.previous !== '0'}
            <tr data-overview-breakdown-remainder="residual" data-overview-breakdown-delta={group.residual.delta}>
              <th scope="row">{t(locale, report.provider === 'oci' && dimension === 'projects' ? 'costChanges.residual' : remainder)}</th>
              {@render breakdownAmounts(group.residual, currency)}
            </tr>
          {/if}
        </tbody>
      </table>
    {:else}
      <p class="secondary">{t(locale, githubProducts && group.state === 'unavailable'
        ? 'costChanges.githubProductsUnavailable' : cloudflareProducts && group.state === 'unavailable'
        ? 'costChanges.cloudflareProductsUnavailable' : openRouterProviders && group.state === 'unavailable'
          ? 'costChanges.openRouterBreakdownsUnavailable'
        : moonshotProducts && group.state === 'unavailable' ? 'costChanges.moonshotProductUnavailable'
        : vercelProducts && group.state === 'unavailable' ? 'costChanges.vercelProductUnavailable'
        : openaiServices ? 'costChanges.openaiBreakdownsUnavailable' : breakdownStates[group.state])}</p>
    {/if}
  </section>
{/snippet}

<div class="month-grid">
  <section class="panel" id="dashboard-month-comparison" aria-labelledby="dashboard-month-comparison-title" tabindex="-1"
    data-comparison-state={comparison ? 'ready' : 'unavailable'}>
    <header class="panel-heading comparison-heading">
      <div>
        <h2 id="dashboard-month-comparison-title">{t(locale, 'dashboard.monthComparison')}</h2>
        <p>{t(locale, 'costChanges.description')}</p>
        {#if breakdownRequested && canShowBreakdown}
          <p>{t(locale, 'dashboard.breakdownHelp')}</p>
        {/if}
      </div>
      {#if canShowBreakdown}
        <a href={breakdownToggle} data-overview-breakdown-toggle data-sveltekit-preload-data="false">
          {t(locale, breakdownRequested ? 'dashboard.breakdownHide' : 'dashboard.breakdownShow')}
        </a>
      {/if}
    </header>
    {#if comparison === null}
      <p class="panel-empty" role="status">{t(locale, 'dashboard.comparisonUnavailable')}</p>
    {:else}
      {#each comparison as report (report.provider)}
        {@const name = providerName(locale, report.provider)}
        {@const moonshot = report.provider === 'moonshot'}
        {@const vercel = report.provider === 'vercel'}
        {@const aimlapi = report.provider === 'aimlapi'}
        {@const spendLabel = report.provider === 'openrouter' ? 'costChanges.openRouterReportedSpend'
          : report.provider === 'cloudflare' ? 'costChanges.cloudflareMetered'
          : vercel ? 'providerDashboard.billed' : moonshot ? 'providerDashboard.reported'
            : aimlapi ? 'forecast.aimlapiMonthAccuracyActual' : null}
        <div class="month-group" data-comparison-provider={report.provider} data-comparison-state={report.state}>
          <div class="group-heading">
            <div>
              <h3>{name}</h3>
              {#if report.provider === 'cloudflare'}<p class="secondary">{t(locale, 'providerDashboard.cloudflareBillingScope')}</p>{/if}
              {#if report.provider === 'openai'}<p class="secondary">{t(locale, 'costChanges.openaiReporting')}</p>{/if}
              {#if report.provider === 'github'}<p class="secondary">{t(locale, 'costChanges.githubManualReporting')}</p>{/if}
              {#if report.provider === 'openrouter'}<p class="secondary">{t(locale, 'costChanges.openRouterReporting')}</p>{/if}
              {#if moonshot}<p class="secondary">{t(locale, 'costChanges.moonshotReporting')}</p>{/if}
              {#if vercel}<p class="secondary">{t(locale, 'costChanges.vercelReporting')}</p>{/if}
              {#if aimlapi}
                <p class="secondary">{t(locale, 'providers.verificationExperimental')} · {t(locale, 'costChanges.aimlapiReporting')}</p>
              {/if}
              {#if report.connection}
                <a class="secondary" href={report.provider === 'openai' || report.provider === 'moonshot' || report.provider === 'vercel'
                  ? providerSourceHref(report.provider, report.connection.id, report.windows?.previous.start, report.windows?.current.end)
                  : '/connections/' + encodeURIComponent(report.connection.id)}>{report.connection.label}</a>
              {/if}
            </div>
            <a href={costsHref(report)} aria-label={t(locale, 'costChanges.title') + ' · ' + name}>
              {t(locale, 'costChanges.title')}
            </a>
          </div>
          {#if report.windows}
            <dl class="fact-grid period">
              <div>
                <dt>{t(locale, 'costChanges.current')}</dt>
                <dd>{@render dates(report.windows.current)} {report.reportingTimeZone}</dd>
              </div>
              <div>
                <dt>{t(locale, 'costChanges.previous')}</dt>
                <dd>{@render dates(report.windows.previous)} {report.reportingTimeZone}</dd>
              </div>
            </dl>
          {/if}
          {#if report.state === 'waiting_for_period'}
            <p class="secondary">{t(locale, 'dashboard.comparisonWaiting', { timeZone: report.reportingTimeZone ?? calendarTimeZone })}</p>
          {:else if report.state !== 'ready'}
            <p class="secondary">{t(locale, moonshot && (report.state === 'no_connection' ||
              report.state === 'unavailable' && report.windows && !report.gaps.length)
              ? 'costChanges.moonshotNoBilling' : comparisonStates[report.state])}</p>
          {/if}
          {#if report.comparisons.length}
            <ul class="month-items">
              {#each report.comparisons as row (row.currency)}
                {@const trendLabel = t(locale, 'dashboard.comparisonDailyTrend', { currency: row.currency })}
                <li class="month-item" data-comparison-currency={row.currency} data-comparison-delta={row.delta}>
                  <h4>{spendLabel ? t(locale, spendLabel) + ' · ' + row.currency : row.currency}</h4>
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
                    <MetricTimeSeries {locale} timeZone={report.reportingTimeZone ?? calendarTimeZone} label={trendLabel} disclosureLabel={trendLabel}
                      mode="line" grain="daily"
                      samples={row.samples.map(sample => ({ at: sample.date, calendarDate: true, value: sample.amount }))}
                      formatValue={(value) => amount(value, row.currency)}
                      formatAxisValue={(value) => formatNumber(locale, value, { maximumSignificantDigits: 3 })} />
                  {:else}
                    <p class="secondary">{t(locale, 'dashboard.comparisonTrendLimited')}</p>
                  {/if}
                  {#if breakdownRequested}
                    {#each breakdownDimensions as dimension (dimension)}
                      {#if !aimlapi || dimension === 'projects'}
                        {@render breakdown(report, row.currency, dimension)}
                      {/if}
                    {/each}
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
          oci: providerName(locale, 'oci'), anthropic: providerName(locale, 'anthropic'),
          cloudflare: providerName(locale, 'cloudflare'), openai: providerName(locale, 'openai'),
          openrouter: providerName(locale, 'openrouter'), moonshot: providerName(locale, 'moonshot')
        })}</p>
      {/each}
    {/if}
  </section>

  <section class="panel" id="dashboard-month-forecast" aria-labelledby="dashboard-month-forecast-title"
    data-forecast-state={forecast ? 'ready' : 'unavailable'} data-oci-forecast-state={forecast?.ociCoverage.state}
    data-openai-forecast-state={forecast?.openaiCoverage.state} data-anthropic-forecast-state={forecast?.anthropicCoverage.state}
    data-cloudflare-forecast-state={forecast?.cloudflareCoverage.state}
    data-moonshot-forecast-state={forecast?.moonshotCoverage.state} data-github-forecast-state={forecast?.githubCoverage.state}
    data-openrouter-forecast-state={forecast?.openrouterCoverage.state} data-vercel-forecast-state={forecast?.vercelCoverage.state}
    data-aimlapi-forecast-state={forecast?.aimlapiCoverage.state}>
    <header class="panel-heading">
      <div>
        <h2 id="dashboard-month-forecast-title">{t(locale, 'dashboard.monthEndForecast')}</h2>
        {#if forecast && showUtcForecastPeriod}
          <p><time datetime={forecast.periodStart.slice(0, 7)}>{monthFormat.format(Date.parse(forecast.periodStart))}</time>
            · {calendarTimeZone}</p>
        {/if}
      </div>
      <a href={forecastDetailsHref}>{t(locale, 'forecast.details')}</a>
    </header>
    {#if forecast === null}
      <p class="panel-empty" role="status">{t(locale, 'dashboard.forecastUnavailable')}</p>
    {:else}
      {@const ociCoverage = forecast.ociCoverage}
      {@const openaiCoverage = forecast.openaiCoverage}
      {@const anthropicCoverage = forecast.anthropicCoverage}
      {@const cloudflareCoverage = forecast.cloudflareCoverage}
      {@const moonshotCoverage = forecast.moonshotCoverage}
      {@const githubCoverage = forecast.githubCoverage}
      {@const openrouterCoverage = forecast.openrouterCoverage}
      {@const vercelCoverage = forecast.vercelCoverage}
      {@const aimlapiCoverage = forecast.aimlapiCoverage}
      {@const cloudflareSubscriptionScopeUnavailable = cloudflareCoverage.subscriptionScopeUnavailableCurrencies ?? []}
      {@const cloudflareUnavailable = cloudflareCoverage.unavailableCurrencies.filter(currency =>
        !cloudflareCoverage.misalignedCurrencies.includes(currency) && !cloudflareSubscriptionScopeUnavailable.includes(currency))}
      <div class="month-group">
        {#if !forecast.truncated && ociCoverage.unavailableCurrencies.length}
          <p class="secondary" role="status" data-oci-unavailable-currencies={ociCoverage.unavailableCurrencies.join(',')}>
            {t(locale, 'forecast.ociUnavailableCurrencies', { currencies: currencyList.format(ociCoverage.unavailableCurrencies) })}
            {#if ociCoverage.state === 'unavailable' && ociCoverage.connection}
              <a href={'/connections/' + encodeURIComponent(ociCoverage.connection.id)}>{ociCoverage.connection.label}</a>
            {/if}
          </p>
        {:else if ociCoverage.state !== 'ready' && ociCoverage.state !== 'no_connection' && !forecast.truncated}
          <p class="secondary" role="status">
            {t(locale, ociForecastStates[ociCoverage.state])}
            {#if ociCoverage.connection}
              <a href={'/connections/' + encodeURIComponent(ociCoverage.connection.id)}>{ociCoverage.connection.label}</a>
            {/if}
          </p>
        {/if}
        {#if !forecast.truncated && ociCoverage.expectedThrough && (ociCoverage.state === 'unavailable' || ociCoverage.unavailableCurrencies.length ||
          forecast.rows.some(row => row.providerId === 'oci' && row.forecast === null))}
          {@const expectedDay = inclusiveEnd(ociCoverage.expectedThrough)}
          <p class="secondary">{t(locale, 'forecast.ociExpectedDay')} ·
            <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
          </p>
        {/if}
        <MonthForecastAccuracy {locale} provider="oci" backtests={ociCoverage.lastMonthBacktests} />
        {#if !forecast.truncated && openaiCoverage.state !== 'no_connection'}
          {#if openaiCoverage.state !== 'ready'}
            <p class="secondary" role="status">{t(locale, openaiForecastStates[openaiCoverage.state])}</p>
          {/if}
          {#if openaiCoverage.unavailableCurrencies.length}
            <p class="secondary" role="status" data-openai-unavailable-currencies={openaiCoverage.unavailableCurrencies.join(',')}>
              {t(locale, 'forecast.openaiUnavailableCurrencies')} · {currencyList.format(openaiCoverage.unavailableCurrencies)}
            </p>
          {/if}
          {#if openaiCoverage.connection}
            <p class="secondary">
              <a href={'/costs?openaiForecastConnection=' + encodeURIComponent(openaiCoverage.connection.id) + '#forecast-title'}>
                {t(locale, 'forecast.openaiConnection')} · {openaiCoverage.connection.label}
              </a>
            </p>
          {:else if openaiCoverage.state === 'ambiguous_scope'}
            <p class="secondary"><a href="/costs#forecast-title">{t(locale, 'forecast.openaiConnection')}</a></p>
          {/if}
          {#if openaiCoverage.expectedThrough}
            {@const expectedDay = inclusiveEnd(openaiCoverage.expectedThrough)}
            <p class="secondary">
              {t(locale, 'forecast.openaiExpectedDay')} · <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
            </p>
          {/if}
        {/if}
        <MonthForecastAccuracy {locale} provider="openai" backtests={openaiCoverage.lastMonthBacktests} />
        {#if !forecast.truncated && anthropicCoverage.state !== 'no_connection'}
          {#if anthropicCoverage.state !== 'ready'}
            <p class="secondary" role="status">{t(locale, anthropicForecastStates[anthropicCoverage.state])}</p>
          {/if}
          {#if anthropicCoverage.unavailableCurrencies.length}
            <p class="secondary" role="status" data-anthropic-unavailable-currencies={anthropicCoverage.unavailableCurrencies.join(',')}>
              {t(locale, 'forecast.anthropicUnavailableCurrencies')} · {currencyList.format(anthropicCoverage.unavailableCurrencies)}
            </p>
          {/if}
          {#if anthropicCoverage.expectedThrough}
            {@const expectedDay = inclusiveEnd(anthropicCoverage.expectedThrough)}
            <p class="secondary">
              {t(locale, 'forecast.anthropicExpectedDay')} · <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
            </p>
          {/if}
          {#if anthropicCoverage.connection || anthropicCoverage.state === 'ambiguous_scope'}
            <p class="secondary">
              <a href={anthropicForecastHref(anthropicCoverage.connection?.id)}>
                {t(locale, 'forecast.anthropicConnection')}{#if anthropicCoverage.connection} · {anthropicCoverage.connection.label}{/if}
              </a>
            </p>
          {/if}
        {/if}
        {#if anthropicCoverage.connection}
          <MonthForecastAccuracy {locale} provider="anthropic" backtests={anthropicCoverage.lastMonthBacktests} />
        {/if}
        {#if !forecast.truncated && cloudflareCoverage.state !== 'no_connection'}
          {#if cloudflareCoverage.state !== 'ready' && cloudflareCoverage.state !== 'waiting_for_period' &&
            (cloudflareCoverage.state !== 'unavailable' || (!cloudflareUnavailable.length &&
              !cloudflareCoverage.misalignedCurrencies.length && !cloudflareSubscriptionScopeUnavailable.length))}
            <p class="secondary" role="status">{t(locale, cloudflareForecastStates[cloudflareCoverage.state])}</p>
          {/if}
          {#if cloudflareUnavailable.length}
            <p class="secondary" role="status" data-cloudflare-unavailable-currencies={cloudflareUnavailable.join(',')}>
              {t(locale, 'forecast.cloudflareUnavailableCurrencies')} · {currencyList.format(cloudflareUnavailable)}
            </p>
          {/if}
          {#if cloudflareCoverage.misalignedCurrencies.length}
            <p class="secondary" role="status" data-cloudflare-misaligned-currencies={cloudflareCoverage.misalignedCurrencies.join(',')}>
              {t(locale, 'forecast.cloudflareMisalignedCurrencies')} · {currencyList.format(cloudflareCoverage.misalignedCurrencies)}
            </p>
          {/if}
          {#if cloudflareSubscriptionScopeUnavailable.length}
            <p class="secondary" role="status" data-cloudflare-subscription-scope-unavailable={cloudflareSubscriptionScopeUnavailable.join(',')}>
              {t(locale, 'forecast.cloudflareSubscriptionScopeUnavailable', { currencies: currencyList.format(cloudflareSubscriptionScopeUnavailable) })}
            </p>
          {/if}
          <p class="secondary" role={cloudflareCoverage.state === 'waiting_for_period' ? 'status' : undefined}>
            {t(locale, 'forecast.cloudflarePolicy')}
          </p>
          {#if cloudflareCoverage.connection}
            <p class="secondary">
              <a href={'/costs?cloudflareForecastConnection=' + encodeURIComponent(cloudflareCoverage.connection.id) + '#forecast-title'}>
                {t(locale, 'forecast.cloudflareConnection')} · {cloudflareCoverage.connection.label}
              </a>
            </p>
          {:else if cloudflareCoverage.state === 'ambiguous_scope'}
            <p class="secondary"><a href="/costs#forecast-title">{t(locale, 'forecast.cloudflareConnection')}</a></p>
          {/if}
          {#if cloudflareCoverage.expectedThrough}
            {@const expectedDay = inclusiveEnd(cloudflareCoverage.expectedThrough)}
            <p class="secondary">
              {t(locale, 'forecast.cloudflareExpectedDay')} · <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
            </p>
          {/if}
        {/if}
        <MonthForecastAccuracy {locale} provider="cloudflare" backtests={cloudflareCoverage.lastMonthBacktests} />
        {#if forecast.cloudflareBillingCycle}
          <CloudflareNativeCycleForecast {locale} cycle={forecast.cloudflareBillingCycle} id="cloudflare-native-cycle-overview-title" />
        {/if}
        {#if !forecast.truncated && moonshotCoverage.state !== 'no_connection'}
          <p class="secondary">
            {providerName(locale, 'moonshot')} · {@render reportingPeriod(moonshotCoverage.reportingPeriod)}
          </p>
          {#if moonshotCoverage.state !== 'ready'}
            <p class="secondary" role="status">{t(locale, moonshotForecastStates[moonshotCoverage.state])}</p>
          {/if}
          {#if moonshotCoverage.unavailableCurrencies.length}
            <p class="secondary" role="status" data-moonshot-unavailable-currencies={moonshotCoverage.unavailableCurrencies.join(',')}>
              {t(locale, 'forecast.moonshotUnavailableCurrencies')} · {currencyList.format(moonshotCoverage.unavailableCurrencies)}
            </p>
          {/if}
          <p class="secondary">{t(locale, 'forecast.moonshotPolicy')}</p>
          {#if moonshotCoverage.expectedThrough}
            {@const expectedDay = inclusiveEnd(moonshotCoverage.expectedThrough)}
            <p class="secondary">{t(locale, 'forecast.moonshotExpectedDay')} ·
              <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time> · {moonshotCoverage.reportingPeriod.timeZone}
              {#if moonshotCoverage.state === 'ready' && moonshotCoverage.connection}
                · <a href={providerSourceHref('moonshot', moonshotCoverage.connection.id,
                  moonshotCoverage.reportingPeriod.periodStart, moonshotCoverage.expectedThrough)}>{t(locale, 'costChanges.source')}</a>
              {/if}
            </p>
          {/if}
          {#if (moonshotCoverage.state === 'ambiguous_scope' || moonshotCoverage.state === 'too_many') && !moonshotCoverage.connection}
            <p class="secondary"><a href="/costs#forecast-title">{t(locale, 'forecast.moonshotConnection')}</a></p>
          {:else if moonshotCoverage.connection && moonshotCoverage.state !== 'ready'}
            <p class="secondary">
              <a href={'/connections/' + encodeURIComponent(moonshotCoverage.connection.id)}>{moonshotCoverage.connection.label}</a>
            </p>
          {/if}
        {/if}
        {#if moonshotCoverage.state !== 'no_connection' && moonshotCoverage.connection}
          <MonthForecastAccuracy {locale} provider="moonshot" backtests={moonshotCoverage.lastMonthBacktests} />
        {/if}
        {#if !forecast.truncated && githubCoverage.state !== 'no_connection'}
          {#if githubCoverage.state !== 'ready'}
            <p class="secondary" role="status" data-github-unavailable-currencies={githubCoverage.unavailableCurrencies.join(',') || undefined}>
              {t(locale, githubForecastStates[githubCoverage.state])}
            </p>
          {/if}
          {#if githubCoverage.state === 'ambiguous_scope'}
            <p class="secondary"><a href="/costs#github-forecast-scope">{t(locale, 'forecast.githubConnection')}</a></p>
          {:else if githubCoverage.connection}
            <p class="secondary">{t(locale, 'forecast.githubPolicy')}</p>
            {#if githubCoverage.expectedThrough}
              {@const expectedDay = inclusiveEnd(githubCoverage.expectedThrough)}
              <p class="secondary">{t(locale, 'forecast.githubExpectedDay')} ·
                <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
              </p>
            {/if}
            {#if githubCoverage.state !== 'ready'}
              <p class="secondary">
                <a href={'/connections/' + encodeURIComponent(githubCoverage.connection.id)}>{githubCoverage.connection.label}</a>
              </p>
            {/if}
          {/if}
        {/if}
        <MonthForecastAccuracy {locale} provider="github" backtests={githubCoverage.lastMonthBacktests} />
        {#if !forecast.truncated && openrouterCoverage.state !== 'no_connection'}
          {#if openrouterCoverage.state !== 'ready' &&
            (openrouterCoverage.state !== 'unavailable' ||
              (!openrouterCoverage.missingDates.length && !openrouterCoverage.adjustmentDates.length))}
            <p class="secondary" role="status">{t(locale, openrouterForecastStates[openrouterCoverage.state])}</p>
          {/if}
          {#if openrouterCoverage.state === 'ambiguous_scope'}
            <p class="secondary"><a href="/costs#openrouter-forecast-scope">{t(locale, 'forecast.openrouterConnection')}</a></p>
          {:else if openrouterCoverage.connection}
            <p class="secondary">{t(locale, 'forecast.openrouterPolicy')}</p>
            {#if openrouterCoverage.expectedThrough}
              {@const expectedDay = inclusiveEnd(openrouterCoverage.expectedThrough)}
              <p class="secondary">{t(locale, 'forecast.openrouterExpectedDay')} ·
                <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
              </p>
            {/if}
            {#if openrouterCoverage.missingDates.length}
              <p class="secondary" role="status" data-openrouter-forecast-missing-dates={openrouterCoverage.missingDates.join(',')}>
                {t(locale, 'forecast.openrouterMissingDays')} · {formattedDates(openrouterCoverage.missingDates)}
              </p>
            {/if}
            {#if openrouterCoverage.adjustmentDates.length}
              <p class="secondary" role="status" data-openrouter-forecast-adjustment-dates={openrouterCoverage.adjustmentDates.join(',')}>
                {t(locale, 'forecast.openrouterAdjustmentDays')} · {formattedDates(openrouterCoverage.adjustmentDates)}
              </p>
            {/if}
            {#if openrouterCoverage.state !== 'ready'}
              <p class="secondary">
                <a href={'/costs?openrouterForecastConnection=' + encodeURIComponent(openrouterCoverage.connection.id) + '#openrouter-forecast-scope'}>
                  {t(locale, 'forecast.details')} · {openrouterCoverage.connection.label}
                </a>
              </p>
            {/if}
          {/if}
        {/if}
        {#if openrouterCoverage.state !== 'no_connection' && openrouterCoverage.connection}
          <MonthForecastAccuracy {locale} provider="openrouter" backtests={openrouterCoverage.lastMonthBacktests} />
        {/if}
        {#if !forecast.truncated && (vercelCoverage.state !== 'no_connection' || vercelScope.selected || vercelScope.invalid)}
          <VercelForecastCoverage {locale} coverage={vercelCoverage} selected={vercelScope.selected} invalid={vercelScope.invalid}
            hasRow={forecast.rows.some(row => row.providerId === 'vercel')} overview />
        {/if}
        {#if !forecast.truncated && (aimlapiCoverage.state !== 'no_connection' || aimlapiScope.selected || aimlapiScope.invalid)}
          <AimlapiForecastCoverage {locale} coverage={aimlapiCoverage} selected={aimlapiScope.selected} invalid={aimlapiScope.invalid}
            hasRow={forecast.rows.some(row => row.providerId === 'aimlapi' && row.forecast)} overview />
        {/if}
        {#if forecast.truncated}
          <p class="secondary">{t(locale, 'forecast.tooMany')}</p>
        {:else if !forecast.rows.length}
          {#if (ociCoverage.state === 'ready' || ociCoverage.state === 'no_connection') &&
            (openaiCoverage.state === 'ready' || openaiCoverage.state === 'no_connection') &&
            (anthropicCoverage.state === 'ready' || anthropicCoverage.state === 'no_connection') &&
            (cloudflareCoverage.state === 'ready' || cloudflareCoverage.state === 'no_connection') &&
            (moonshotCoverage.state === 'ready' || moonshotCoverage.state === 'no_connection') &&
            (githubCoverage.state === 'ready' || githubCoverage.state === 'no_connection') &&
            (openrouterCoverage.state === 'ready' || openrouterCoverage.state === 'no_connection') &&
            (aimlapiCoverage.state === 'ready' ||
              (aimlapiCoverage.state === 'no_connection' && !aimlapiScope.selected && !aimlapiScope.invalid)) &&
            (vercelCoverage.state === 'ready' ||
              (vercelCoverage.state === 'no_connection' && !vercelScope.selected && !vercelScope.invalid))}
            <p class="secondary">{t(locale, 'forecast.empty')}</p>
          {/if}
        {:else}
          {#if forecast.rows.some(row => row.fixedCosts?.billed)}
            <p class="secondary">{t(locale, 'contracts.forecastHelp')}</p>
          {/if}
          <ul class="month-items">
            {#each forecast.rows as row (JSON.stringify([row.connectionId, row.currency]))}
              {@const lastDay = inclusiveEnd(row.observedThrough)}
              {@const combined = row.fixedCosts?.monthEndTotal}
              <li class="month-item" data-forecast-provider={row.providerId} data-forecast-connection={row.connectionId}
                data-forecast-currency={row.currency} data-forecast-method={row.method} data-forecast-amount={row.forecast?.amount}
                data-forecast-reason={row.reason}
                data-forecast-period-start={row.reportingPeriod?.periodStart} data-forecast-period-end={row.reportingPeriod?.periodEnd}
                data-forecast-period-time-zone={row.reportingPeriod?.timeZone}>
                <div class="group-heading">
                  <div>
                    <a class="record-name" href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a>
                    <p class="secondary">{providerName(locale, row.providerId)}</p>
                  </div>
                  <strong>{row.currency}</strong>
                </div>
                <dl class="fact-grid figures">
                  <div>
                    <dt>{t(locale, row.providerId === 'github' ? 'forecast.githubNetUsageEstimate'
                      : row.providerId === 'openrouter' ? 'forecast.openrouterCreditUsageEstimate'
                      : row.providerId === 'aimlapi' ? 'forecast.aimlapiModelCostEstimate' : forecastMethodKeys[row.method])}</dt>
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
                        {#if row.fixedCosts.recordedInvoiceBilled}
                          {@const recorded = row.fixedCosts.recordedInvoiceBilled}
                          <span class="secondary" data-cloudflare-recorded-invoice-billed={recorded.amount}>
                            {t(locale, 'cloudflareFixedInvoice.included', { amount: amount(recorded.amount, recorded.currency) })}
                          </span>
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
                  {t(locale, row.reportingPeriod ? 'forecast.observedThroughLocal' : 'forecast.observedThrough')} ·
                  <time datetime={lastDay}>{formatCalendarDate(locale, lastDay)}</time>
                  {#if row.reportingPeriod} · {row.reportingPeriod.timeZone}{/if}
                  · {t(locale, 'metric.days')} {formatNumber(locale, row.observedDays)}
                </p>
                {#if row.reportingPeriod}
                  <p class="secondary">{@render reportingPeriod(row.reportingPeriod)}</p>
                {/if}
                <p class="secondary">
                  {t(locale, 'common.updated')} ·
                  <time datetime={row.lastObservedAt}>{formatDateTime(locale, row.reportingPeriod?.timeZone ?? calendarTimeZone, row.lastObservedAt)}</time>
                  · <a href={row.sourceRef} aria-label={t(locale, 'common.docs') + ' · ' + providerName(locale, row.providerId)}>
                    {t(locale, 'common.docs')}
                  </a>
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
        <div>
          <h3>{t(locale, 'contracts.cashSchedule')}</h3>
          {#if forecast && !showUtcForecastPeriod}
            <p class="secondary"><time datetime={forecast.periodStart.slice(0, 7)}>{monthFormat.format(Date.parse(forecast.periodStart))}</time>
              · {calendarTimeZone}</p>
          {/if}
        </div>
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
                    <dd>
                      {amount(total.billed.amount, total.currency)}
                      {#if total.recordedInvoiceBilled}
                        {@const recorded = total.recordedInvoiceBilled}
                        <span class="secondary" data-cloudflare-recorded-invoice-billed={recorded.amount}>
                          {t(locale, 'cloudflareFixedInvoice.included', { amount: amount(recorded.amount, recorded.currency) })}
                        </span>
                      {/if}
                    </dd>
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
  h4, h5 { font-size: .85rem; font-weight: 650; }
  h5 { margin: 0; }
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
  .comparison-heading { flex-wrap: wrap; }
  .comparison-heading > div { flex: 1 1 16rem; }
  #dashboard-month-comparison { scroll-margin-block-start: 72px; }
  .breakdown {
    display: grid;
    gap: .35rem;
    border-block-start: 1px solid var(--border);
    margin-block-start: .65rem;
    padding-block-start: .55rem;
  }
  .breakdown-links { display: flex; flex-wrap: wrap; gap: .25rem .65rem; }
  .breakdown-table { table-layout: fixed; font-size: .8125rem; font-variant-numeric: tabular-nums; }
  .breakdown-table th, .breakdown-table td { padding: .35rem .4rem; overflow-wrap: anywhere; }
  .breakdown-table thead th { white-space: normal; }
  .breakdown-table thead th:first-child { inline-size: 34%; }
  .breakdown-table tbody th { min-inline-size: 0; }
  .breakdown-table th:not(:first-child), .breakdown-table td { text-align: end; }
  .breakdown-change { font-weight: 650; }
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
