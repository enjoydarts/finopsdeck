<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { DashboardWidgetId } from '$lib/dashboard-layout';
  import DashboardLayoutEditor from '$lib/ui/DashboardLayoutEditor.svelte';
  import DashboardScopeFilters from '$lib/ui/DashboardScopeFilters.svelte';
  import DashboardProjectCosts from '$lib/ui/DashboardProjectCosts.svelte';
  import { dashboardFilterQuery } from '$lib/dashboard-filters';
  import { formatDateTime, formatMoney, formatNumber, t } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import ObservationChart from '$lib/ui/ObservationChart.svelte';
  import Observations from '$lib/ui/Observations.svelte';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { billingCyclePeriod } from '$lib/ui/ProviderSpendSummary.svelte';
  import { exactReading, measurementQuality, measurementReading, metricName, metricValue, providerName } from '$lib/ui/measurements';
  import DashboardAttention from './DashboardAttention.svelte';
  import DashboardBudget from './DashboardBudget.svelte';
  import DashboardMonth from './DashboardMonth.svelte';
  import DashboardResources from './DashboardResources.svelte';
  import OverviewScopedFixedCosts from './OverviewScopedFixedCosts.svelte';
  import OverviewScopedForecast from './OverviewScopedForecast.svelte';
  import OverviewScopedSpend from './OverviewScopedSpend.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const billingTimeZone = 'UTC';
  const balancePreviewLimit = 6;

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let realMetrics = $derived(data.metrics.filter((row) => row.source === 'api'));
  let realHistory = $derived(data.history.filter(row => row.source === 'api'));
  let chartMetrics = $derived(realHistory.length ? realHistory : realMetrics);
  let chartKind: 'cost' | 'balance' = $derived(chartMetrics.some((row) => row.kind === 'cost' && row.currency)
    || !chartMetrics.some((row) => row.kind === 'balance' && row.currency) ? 'cost' : 'balance');
  let samples = $derived(data.metrics.filter((row) => row.source === 'fixture'));
  let syntheticCount = $derived(samples.length);
  let missing = $derived(data.connections.filter(connection => connection.providerId !== 'fixture' && !connection.lastCollectedAt).length);
  let latest = $derived(realMetrics.reduce<string | null>(
    (current, row) => !current || row.observedAt > current ? row.observedAt : current, null));
  let providerHealth = $derived([...Map.groupBy(data.connections, connection => connection.providerId)]);
  let openAlerts = $derived(data.alerts.filter((alert) => !alert.resolvedAt).length);
  let liveConnections = $derived(data.liveConnectionCount);
  let monthFormatter = $derived(new Intl.DateTimeFormat(locale, {month:'long', year:'numeric', timeZone:billingTimeZone}));
  const componentLabels = { billed: 'providerDashboard.billed', reported: 'providerDashboard.reported' } as const;

  let balances = $derived(realMetrics.filter((row) => row.kind === 'balance'));
  let balanceGauges = $derived(balances.filter(row => !data.resourceOutlook.balances?.rows.some(wallet =>
    wallet.balance && row.providerId === wallet.providerId && row.connectionId === wallet.connectionId &&
    row.resourceId === wallet.resourceId && row.metricId === wallet.metricId && row.currency === wallet.currency)));
  let coveredWallets = $derived(balanceGauges.length < balances.length);
  let showBalanceHeadline = $derived(!coveredWallets || balanceGauges.length > 0);
  let estimates = $derived(realMetrics.filter((row) => row.kind === 'cost' && row.quality === 'estimated'));
  let estimate = $derived(estimates.length === 1 ? estimates[0] : undefined);

  const panels: Partial<Record<DashboardWidgetId, Snippet>> = {
    attention, financialSummary, monthOutlook, budgets, resourceOutlook,
    billingCycles, overviewFacts, trendAndSources, observations, connectionHealth
  };
  let visibleWidgets = $derived(data.layout.widgets.filter(widget => widget.visible));

  function observationPage(page: number) {
    const query = dashboardFilterQuery(data.filters.filters);
    query.set('page',String(page));
    return '?' + query + '#filtered-observations';
  }
</script>

<svelte:head>
  <title>{t(locale, 'dashboard.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'dashboard.title')}</h1>
    <p class="page-description">{t(locale, 'dashboard.description')}</p>
  </div>
  <a href="/connections#add-connection" class="button button-primary">{t(locale, 'dashboard.connect')}</a>
</header>

<DashboardScopeFilters state={data.filters} {locale} route="/" hint="dashboardFilters.overviewHint"
  defaultDates={data.projectCosts ? {from:data.projectCosts.from,to:data.projectCosts.to} : undefined} />

{#if data.filters.active}
  {#each visibleWidgets as widget (widget.id)}
    {#if widget.id === 'attention' && data.scopedAttention}
      <DashboardAttention {locale} {timeZone} attention={data.scopedAttention} expanded={data.attentionExpanded}
        breakdownRequested={data.breakdownRequested} filters={data.filters.filters} />
    {:else if widget.id === 'financialSummary' && data.scopedSpend}
      <OverviewScopedSpend report={data.scopedSpend} ociDetails={data.scopedOciDetails} {locale} />
    {:else if widget.id === 'monthOutlook'}
      {#if data.scopedForecast}<OverviewScopedForecast report={data.scopedForecast} {locale} />{/if}
      {#if data.scopedFixedCosts}<OverviewScopedFixedCosts report={data.scopedFixedCosts} {locale} />{/if}
    {:else if widget.id === 'budgets' && data.scopedBudget}
      <DashboardBudget {locale} {timeZone} budgetProgress={data.scopedBudget.report} scope={data.scopedBudget.scope} />
    {:else if widget.id === 'resourceOutlook' && data.scopedResources}
      <DashboardResources {locale} {timeZone} resourceOutlook={data.scopedResources.outlook} scope={data.scopedResources.scope} />
    {/if}
  {/each}
  {#if data.projectCosts}
    <DashboardProjectCosts report={data.projectCosts} {locale} {timeZone} />
  {:else if data.scopedMeasurements}
    {@const result = data.scopedMeasurements}
    <div id="filtered-observations" data-filtered-observations>
      <ObservationChart {locale} {timeZone} rows={result.rows} />
      <Observations {locale} {timeZone} rows={result.rows} title={t(locale,'dashboard.metrics')}
        emptyText={t(locale,'dashboard.emptyTitle')} detailed history={!!(data.filters.filters.from || data.filters.filters.to)} />
      {#if result.currentPage > 1 || result.hasNext}
        <nav class="filter-bar" aria-label={t(locale,'dashboard.metrics')}>
          <span>{t(locale,'usage.pageRange',{
            first:formatNumber(locale,(result.currentPage - 1) * result.pageSize + 1),
            last:formatNumber(locale,Math.min(result.currentPage * result.pageSize,result.total)),
            total:formatNumber(locale,result.total),page:formatNumber(locale,result.currentPage),
            pages:formatNumber(locale,Math.ceil(result.total / result.pageSize))
          })}</span>
          {#if result.currentPage > 1}
            <a class="button button-secondary" href={observationPage(result.currentPage - 1)}>{t(locale,'projects.previous')}</a>
          {/if}
          {#if result.hasNext}
            <a class="button button-secondary" href={observationPage(result.currentPage + 1)}>{t(locale,'projects.next')}</a>
          {/if}
        </nav>
      {/if}
    </div>
  {/if}
{:else}
  {#key data.layout.revision}
    <DashboardLayoutEditor layout={data.layout} {locale} kind="overview" query={data.layoutQuery}
      saved={data.layoutSaved} feedback={form?.layoutError ?? null} />
  {/key}

  {#each visibleWidgets as widget (widget.id)}
    <div data-dashboard-widget={widget.id}>
      {@render panels[widget.id]?.()}
    </div>
  {:else}
    <p class="panel panel-empty">{t(locale, 'dashboardLayout.empty')}</p>
  {/each}
{/if}

{#snippet attention()}
  <DashboardAttention {locale} {timeZone} attention={data.attention} expanded={data.attentionExpanded}
    breakdownRequested={data.breakdownRequested} hasLiveConnections={liveConnections > 0} />
{/snippet}

{#snippet financialSummary()}
  {#if data.monthlyCosts}
    {@const { collected, coverage, periodStart } = data.monthlyCosts}
    <section aria-label={t(locale, 'dashboard.qualityBreakdown')} class={['headline-grid', { 'balance-headline-hidden': !showBalanceHeadline }]}>
      <article class="panel headline" data-calendar-month-costs>
        <h2>{t(locale, 'dashboard.collectedCosts')}</h2>
        <p class="headline-period">{monthFormatter.format(new Date(periodStart))} · {billingTimeZone}</p>
        {#each collected.totals as total (total.currency)}
          <p class="headline-value" data-calendar-currency={total.currency}>{formatAlertValue(locale,total.amount,total.currency,'money')}</p>
        {:else}
          <p class="headline-value">{t(locale, 'common.emptyValue')}</p>
          <p class="headline-caption">{t(locale,liveConnections ? 'dashboard.noCollectedCosts' : 'connections.empty')}</p>
        {/each}
        {#if collected.totals.length}
          <dl class="headline-caption calendar-breakdown">
            {#each (['billed', 'reported'] as const) as source (source)}
              {#if collected.components[source].length}
                <div data-calendar-cost-component={source}>
                  <dt>{t(locale, componentLabels[source])}</dt>
                  <dd>
                    <ul>
                      {#each collected.components[source] as total (total.currency)}
                        <li>{formatAlertValue(locale, total.amount, total.currency, 'money')}</li>
                      {/each}
                    </ul>
                  </dd>
                </div>
              {/if}
            {/each}
          </dl>
          {#if coverage.originalCurrencies.length}
            <p class="headline-caption">{t(locale, 'dashboard.originalCostCurrencies')}</p>
          {/if}
        {/if}
        {#if liveConnections}
          <div class="headline-caption calendar-coverage" data-calendar-cost-coverage
            data-calendar-excluded-connections={coverage.excludedConnections} data-calendar-excluded-providers={coverage.excludedProviders}>
            <p>{t(locale, 'dashboard.billingCoverage', {
              covered: formatNumber(locale, collected.coveredConnections), all: formatNumber(locale, liveConnections)
            })}</p>
            <p>{t(locale, 'dashboard.providerCostCoverage', {
              covered: formatNumber(locale, collected.coveredProviders), all: formatNumber(locale, coverage.totalProviders)
            })}</p>
            <p>{t(locale, 'dashboard.costCoverageExcluded', {
              connections: formatNumber(locale, coverage.excludedConnections), providers: formatNumber(locale, coverage.excludedProviders)
            })}</p>
          </div>
        {/if}
        {#if collected.latest}
          <p class="headline-period">
            {t(locale, 'dashboard.latest')} · <time datetime={collected.latest}>{formatDateTime(locale, timeZone, collected.latest)}</time>
          </p>
        {/if}
        {#if liveConnections}
          <a class="headline-caption" href="/dashboards">{t(locale,'dashboard.collectedCostSources')}</a>
        {/if}
        {#if collected.partial}
          <p class="headline-caption">{t(locale, 'dashboard.collectedCostsPartial')}</p>
        {/if}
      </article>
      <article class="panel headline">
        <h2>{t(locale, 'dashboard.estimated')}</h2>
        {#if estimate}
          <p class="headline-value">{metricValue(locale, estimate)}</p>
        {:else if estimates.length > 1}
          <p class="headline-value">{t(locale, 'dashboard.seriesCount', {count:formatNumber(locale, estimates.length)})}</p>
        {:else}
          <p class="headline-value">{t(locale, 'common.emptyValue')}</p>
          <p class="headline-caption">{t(locale, liveConnections ? 'dashboard.noEstimates' : 'connections.empty')}</p>
        {/if}
        {#if estimate?.periodStart && estimate.periodEnd}
          <p class="headline-period">
            <time datetime={estimate.periodStart}>{formatDateTime(locale, timeZone, estimate.periodStart)}</time>
            <span aria-hidden="true"> – </span>
            <time datetime={estimate.periodEnd}>{formatDateTime(locale, timeZone, estimate.periodEnd)}</time>
          </p>
        {/if}
        <a href="/costs" class="headline-caption">
          {formatNumber(locale, estimates.length)} · {t(locale, 'dashboard.observations')}
        </a>
      </article>
      {#if showBalanceHeadline}
        <article class="panel headline" data-overview-balances>
          <h2>{t(locale, coveredWallets ? 'dashboard.otherBalances' : 'dashboard.balance')}</h2>
          {#if balanceGauges.length}
            <ul class="balance-readings">
              {#each balanceGauges.slice(0, balancePreviewLimit) as row (JSON.stringify([row.connectionId, row.metricId, row.resourceId, row.currency, row.observedAt]))}
                {@const exact = exactReading(locale, row)}
                <li data-overview-balance-connection={row.connectionId} data-overview-balance-currency={row.currency ?? undefined}
                  data-overview-balance-resource={row.resourceId} data-overview-balance-amount={exact === undefined ? undefined : row.value}>
                  <h3>{metricName(locale, row)}</h3>
                  <p class="table-secondary">
                    {providerName(locale, row.providerId)} ·
                    <a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a> ·
                    <span title={row.resourceName ? row.resourceId : undefined}>
                      {row.resourceName || (row.resourceId === 'account' ? t(locale, 'metric.account') : row.resourceId)}
                    </span>
                  </p>
                  <p class="balance-reading" title={row.currency ? undefined : exact}>
                    {row.currency && exact !== undefined ? formatAlertValue(locale, row.value, row.currency, 'money') : measurementReading(locale, row)}
                  </p>
                  <p class="table-secondary">
                    {measurementQuality(locale, row.quality)} · {t(locale, 'metric.observed')} ·
                    <time datetime={row.observedAt}>{formatDateTime(locale, timeZone, row.observedAt)}</time>
                  </p>
                </li>
              {/each}
            </ul>
            {#if balanceGauges.length > balancePreviewLimit}
              <p class="table-secondary">{t(locale, 'dashboard.moreInReport')}</p>
            {/if}
          {:else}
            <p class="headline-value">{t(locale, 'common.emptyValue')}</p>
            <p class="headline-caption">{t(locale, !liveConnections ? 'connections.empty'
              : data.balanceSupported ? 'dashboard.noBalances' : 'dashboard.balanceUnsupported')}</p>
          {/if}
          <a href="/usage" class="headline-caption">
            {formatNumber(locale, balanceGauges.length)} · {t(locale, 'dashboard.observations')}
          </a>
        </article>
      {/if}
    </section>
  {/if}
{/snippet}

{#snippet monthOutlook()}
  <DashboardMonth {locale} comparison={data.costComparison} forecast={data.monthEndForecast}
    breakdownRequested={data.breakdownRequested} attentionExpanded={data.attentionExpanded}
    vercelScope={data.vercelForecastScope} aimlapiScope={data.aimlapiForecastScope} />
{/snippet}

{#snippet budgets()}
  <DashboardBudget {locale} {timeZone} budgetProgress={data.budgetProgress} />
{/snippet}

{#snippet resourceOutlook()}
  <DashboardResources {locale} {timeZone} resourceOutlook={data.resourceOutlook} />
{/snippet}

{#snippet billingCycles()}
  {#if data.monthlyCosts?.billingCycles.length}
    <section class="panel" aria-labelledby="billing-cycles-title">
      <header class="panel-heading">
        <h2 id="billing-cycles-title">{t(locale,'providerDashboard.billingCycleSpend')}</h2>
        {#if data.monthlyCosts.billingCycles.some(cycle => cycle.providerId === 'cloudflare')}
          <p>{t(locale,'providerDashboard.cloudflareBillingScope')}</p>
        {/if}
      </header>
      <ul class="record-list billing-cycles">
        {#each data.monthlyCosts.billingCycles as cycle (JSON.stringify([cycle.providerId,cycle.connectionId,cycle.periodStart]))}
          <li data-billing-cycle-start={cycle.periodStart}>
            <div class="provider-identity">
              <ProviderLogo providerId={cycle.providerId} size="small" />
              <div>
                <a class="record-name" href={'/dashboards/' + encodeURIComponent(cycle.providerId) + '?evidence=spend#provider-spend-summary'}>
                  {providerName(locale,cycle.providerId)}
                </a>
                <p class="table-secondary">
                  {data.connections.find(connection => connection.id === cycle.connectionId)?.label ?? cycle.connectionId}
                  · {@render billingCyclePeriod(locale,cycle.periodStart,cycle.periodEnd)}
                </p>
                {#if cycle.partial}
                  <p class="table-secondary">{t(locale,'providerDashboard.partialSpend')}</p>
                {/if}
              </div>
            </div>
            <ul class="cycle-totals">
              {#each cycle.totals as total (total.currency)}
                <li><strong>{formatMoney(locale,total.currency,total.amount)}</strong> <small>{total.currency}</small></li>
              {/each}
              {#each cycle.unavailableCurrencies ?? [] as currency (currency)}
                <li data-unavailable-billing-currency={currency}><strong>{t(locale,'common.unknown')}</strong> <small>{currency}</small></li>
              {/each}
            </ul>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
{/snippet}

{#snippet overviewFacts()}
  <dl class="panel overview-facts">
    <div>
      <dt>{t(locale, 'dashboard.latest')}</dt>
      <dd>
        {#if latest}
          <time datetime={latest}>{formatDateTime(locale, timeZone, latest)}</time>
        {:else}
          {t(locale, 'connections.noneCollected')}
        {/if}
      </dd>
    </div>
    <div>
      <dt>{t(locale, 'common.currency')}</dt>
      <dd><a href="/settings" title={t(locale, 'settings.currencyHint')}>{data.settings.displayCurrency}</a></dd>
    </div>
    <div>
      <dt>{t(locale, 'dashboard.liveConnections')}</dt>
      <dd><a href="/dashboards">{formatNumber(locale, liveConnections)}</a></dd>
    </div>
  </dl>
{/snippet}

{#snippet trendAndSources()}
  <div class="dashboard-grid">
    <ObservationChart {locale} {timeZone} rows={chartMetrics} kind={chartKind} />

    <section class="panel availability" aria-labelledby="availability-title">
      <header class="panel-heading">
        <h2 id="availability-title">{t(locale, 'dashboard.dataSources')}</h2>
      </header>
      <dl class="data-facts">
        <div>
          <dt>{t(locale, 'dashboard.live')}</dt>
          <dd>{formatNumber(locale, realMetrics.length)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'dashboard.synthetic')}</dt>
          <dd>{formatNumber(locale, syntheticCount)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'dashboard.missing')}</dt>
          <dd>{formatNumber(locale, missing)}</dd>
        </div>
        <div>
          <dt><a href="/alerts">{t(locale, 'dashboard.openAlerts')}</a></dt>
          <dd>{formatNumber(locale, openAlerts)}</dd>
        </div>
      </dl>
      {#if syntheticCount > 0 && realMetrics.length === 0}
        <p class="panel-note">{t(locale, 'dashboard.syntheticOnly')}</p>
      {/if}
    </section>
  </div>
{/snippet}

{#snippet observations()}
  <Observations {locale} {timeZone} rows={realMetrics} title={t(locale, 'dashboard.metrics')}
    emptyText={t(locale, 'dashboard.emptyDescription')} />
  {#if samples.length}
    <div class="sample-data-panel">
      <Observations {locale} {timeZone} rows={samples} title={t(locale,'dashboard.synthetic')}
        emptyText={t(locale,'connections.syntheticNotice')} />
    </div>
  {/if}
{/snippet}

{#snippet connectionHealth()}
  <section class="panel" aria-labelledby="health-title">
    <header class="panel-heading">
      <h2 id="health-title">{t(locale, 'dashboard.connectionHealth')}</h2>
      <a href="/connections">{t(locale, 'dashboard.viewConnections')}</a>
    </header>
    {#if data.connections.length}
      <ul class="record-list health-list">
        {#each providerHealth as [providerId, connections] (providerId)}
          {@const providerTotals = data.monthlyCosts?.byProvider[providerId]}
          <li class={{'synthetic-record':providerId === 'fixture'}} data-health-provider={providerId}>
            <div class="provider-identity">
              <ProviderLogo {providerId} size="small" />
              <div>
                <a class="record-name" href={'/dashboards/' + encodeURIComponent(providerId)}>{providerName(locale, providerId)}</a>
                {#if providerTotals?.length}
                  <span class="table-secondary">{t(locale,'providerDashboard.monthSpend')} · {providerTotals
                    .map(total => formatMoney(locale,total.currency,total.amount)).join(' · ')}</span>
                {/if}
              </div>
            </div>
            <details>
              <summary>{t(locale,'providerDashboard.connectionCount',{count:formatNumber(locale,connections.length)})}</summary>
              <ul class="record-list">
                {#each connections as connection (connection.id)}
                  {@const quota = data.quotaLeaders[connection.id]}
                  <li>
                    <div class="provider-identity">
                      <div>
                        <a class="record-name" href={'/connections/' + encodeURIComponent(connection.id)}>{connection.label}</a>
                        <span class="table-secondary">{t(locale,'connections.reference')} · <code>{connection.id.slice(0,8)}</code>
                          {#if data.resourceCounts[connection.id]} · {t(locale,'connections.resourceCount',{
                            count:formatNumber(locale,data.resourceCounts[connection.id])
                          })}{/if}
                        </span>
                        {#if quota?.utilizationPercent != null}
                          <span class="table-secondary">{t(locale, 'dashboard.highestUtilization')}
                            · {metricName(locale, {providerId:connection.providerId,metricId:quota.metricKey})}
                            · {formatNumber(locale,quota.utilizationPercent,{maximumFractionDigits:2})}%</span>
                          {#if quota.windowStart || quota.resetAt || quota.windowEnd}
                            <span class="table-secondary">{[quota.windowStart, quota.resetAt ?? quota.windowEnd].filter(Boolean)
                              .map((date) => formatDateTime(locale,timeZone,date!)).join(' – ')}</span>
                          {/if}
                        {/if}
                        {#if connection.lastCollectedAt}
                          <time class="table-secondary" datetime={connection.lastCollectedAt}>{formatDateTime(locale,timeZone,connection.lastCollectedAt)}</time>
                        {:else}
                          <span class="table-secondary">{t(locale,'connections.noneCollected')}</span>
                        {/if}
                      </div>
                    </div>
                    <ConnectionStatus {locale} providerId={connection.providerId} status={connection.status} />
                  </li>
                {/each}
              </ul>
            </details>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="panel-empty">{t(locale, 'connections.empty')}</p>
    {/if}
  </section>
{/snippet}

<style>
  [data-dashboard-widget] { display: contents; }
  [data-dashboard-widget] > :global(*) { min-inline-size: 0; }
  @media (min-width: 1091px) {
    .headline-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .headline-grid.balance-headline-hidden { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (min-width: 621px) and (max-width: 1090px) {
    .headline-grid:not(.balance-headline-hidden) [data-calendar-month-costs] { grid-row: span 2; }
  }
  .calendar-breakdown { border-block-start: 1px solid var(--border); padding-block-start: 0.5rem; }
  .calendar-breakdown div { margin-block-end: 0.5rem; }
  .calendar-breakdown dt { font-weight: 600; }
  .calendar-breakdown ul { list-style: none; padding: 0; font-variant-numeric: tabular-nums; }
  .calendar-coverage { display: grid; gap: 0.25rem; margin-block: 0.5rem; }
  .balance-readings { margin-block: .35rem .5rem; padding: 0; list-style: none; }
  .balance-readings li { padding-block: .45rem; overflow-wrap: anywhere; }
  .balance-readings li + li { border-block-start: 1px solid var(--border); }
  .balance-reading { font-size: 1.05rem; font-weight: 650; font-variant-numeric: tabular-nums; }
  .billing-cycles > li { flex-wrap: wrap; }
  .cycle-totals { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: .35rem 1rem; }
  .cycle-totals strong { font-size: 1.15rem; font-variant-numeric: tabular-nums; }
  .health-list > li { display: grid; gap: .55rem; }
  .health-list summary { cursor: pointer; color: var(--muted); font-size: .85rem; }
  .health-list details li { padding-inline: 0; }
</style>
