<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, t } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import ObservationChart from '$lib/ui/ObservationChart.svelte';
  import Observations from '$lib/ui/Observations.svelte';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { billingCyclePeriod } from '$lib/ui/ProviderSpendSummary.svelte';
  import { metricName, metricValue, providerName } from '$lib/ui/measurements';
  import DashboardAttention from './DashboardAttention.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const billingTimeZone = 'UTC';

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
  let loneForecast = $derived.by(() => {
    if (data.forecasts.length !== 1) return null;
    const row = data.forecasts[0];
    return row.fixedCosts ? row.fixedCosts.monthEndTotal : row.forecast;
  });
  let calendarMonth = $derived(new Intl.DateTimeFormat(locale, {month:'long', year:'numeric',timeZone:billingTimeZone})
    .format(new Date(data.monthlyCosts.periodStart)));
  let collected = $derived(data.monthlyCosts.collected);
  let coverage = $derived(data.monthlyCosts.coverage);
  const componentLabels = { billed: 'providerDashboard.billed', reported: 'providerDashboard.reported' } as const;

  let headlines = $derived([
    { label: 'dashboard.estimated', rows: realMetrics.filter((row) => row.kind === 'cost' && row.quality === 'estimated'),
      empty:'dashboard.noEstimates' },
    { label: 'dashboard.balance', rows: realMetrics.filter((row) => row.kind === 'balance'),
      empty:data.balanceSupported ? 'dashboard.noBalances' : 'dashboard.balanceUnsupported' }
  ] as const);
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

<DashboardAttention {locale} {timeZone} attention={data.attention} expanded={data.attentionExpanded}
  hasLiveConnections={data.monthlyCosts.connections > 0} />

<section aria-label={t(locale, 'dashboard.qualityBreakdown')} class="headline-grid">
  <article class="panel headline" data-calendar-month-costs>
    <h2>{t(locale, 'dashboard.collectedCosts')}</h2>
    <p class="headline-period">{calendarMonth} · {billingTimeZone}</p>
    {#each collected.totals as total (total.currency)}
      <p class="headline-value" data-calendar-currency={total.currency}>{formatAlertValue(locale,total.amount,total.currency,'money')}</p>
    {:else}
      <p class="headline-value">{t(locale, 'common.emptyValue')}</p>
      <p class="headline-caption">{t(locale,data.monthlyCosts.connections ? 'dashboard.noCollectedCosts' : 'connections.empty')}</p>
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
    {#if data.monthlyCosts.connections}
      <div class="headline-caption calendar-coverage" data-calendar-cost-coverage
        data-calendar-excluded-connections={coverage.excludedConnections} data-calendar-excluded-providers={coverage.excludedProviders}>
        <p>{t(locale, 'dashboard.billingCoverage', {
          covered: formatNumber(locale, collected.coveredConnections), all: formatNumber(locale, data.monthlyCosts.connections)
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
    {#if data.monthlyCosts.connections}
      <a class="headline-caption" href="/dashboards">{t(locale,'dashboard.collectedCostSources')}</a>
    {/if}
    {#if collected.partial}
      <p class="headline-caption">{t(locale, 'dashboard.collectedCostsPartial')}</p>
    {/if}
  </article>
  {#each headlines as item (item.label)}
    {@const row = item.rows.length === 1 ? item.rows[0] : undefined}
    <article class="panel headline">
      <h2>{t(locale, item.label)}</h2>
      {#if row}
        <p class="headline-value">{metricValue(locale,row)}</p>
      {:else if item.rows.length > 1}
        <p class="headline-value">{t(locale,'dashboard.seriesCount',{count:formatNumber(locale,item.rows.length)})}</p>
      {:else}
        <p class="headline-value">{t(locale,'common.emptyValue')}</p>
        <p class="headline-caption">{t(locale,data.monthlyCosts.connections ? item.empty : 'connections.empty')}</p>
      {/if}
      {#if row?.periodStart && row.periodEnd}
        <p class="headline-period">
          <time datetime={row.periodStart}>{formatDateTime(locale, timeZone, row.periodStart)}</time>
          <span aria-hidden="true"> – </span>
          <time datetime={row.periodEnd}>{formatDateTime(locale, timeZone, row.periodEnd)}</time>
        </p>
      {/if}
      <a href={item.label === 'dashboard.balance' ? '/usage' : '/costs'} class="headline-caption">
        {formatNumber(locale, item.rows.length)} · {t(locale, 'dashboard.observations')}
      </a>
    </article>
  {/each}
  <article class="panel headline">
    <h2>{t(locale, 'forecast.title')}</h2>
    <p class="headline-value">{loneForecast ? formatMoney(locale,loneForecast.currency,loneForecast.amount)
      : data.forecasts.length ? t(locale,'dashboard.seriesCount',{count:formatNumber(locale,data.forecasts.length)})
      : t(locale,'common.emptyValue')}</p>
    {#if !data.forecasts.length}
      <p class="headline-caption">{t(locale,'forecast.empty')}</p>
    {/if}
    <a href="/costs#forecast-title" class="headline-caption">{t(locale, 'forecast.details')}</a>
  </article>
</section>

{#if data.monthlyCosts.billingCycles.length}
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
              <a class="record-name" href={'/dashboards/' + encodeURIComponent(cycle.providerId) + '#provider-spend-summary'}>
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
          </ul>
        </li>
      {/each}
    </ul>
  </section>
{/if}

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
    <dd><a href="/dashboards">{formatNumber(locale, data.monthlyCosts.connections)}</a></dd>
  </div>
</dl>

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

<Observations {locale} {timeZone} rows={realMetrics} title={t(locale, 'dashboard.metrics')}
  emptyText={t(locale, 'dashboard.emptyDescription')} />
{#if samples.length}
  <div class="sample-data-panel">
    <Observations {locale} {timeZone} rows={samples} title={t(locale,'dashboard.synthetic')}
      emptyText={t(locale,'connections.syntheticNotice')} />
  </div>
{/if}

<section class="panel" aria-labelledby="health-title">
  <header class="panel-heading">
    <h2 id="health-title">{t(locale, 'dashboard.connectionHealth')}</h2>
    <a href="/connections">{t(locale, 'dashboard.viewConnections')}</a>
  </header>
  {#if data.connections.length}
    <ul class="record-list health-list">
      {#each providerHealth as [providerId, connections] (providerId)}
        <li class={{'synthetic-record':providerId === 'fixture'}} data-health-provider={providerId}>
          <div class="provider-identity">
            <ProviderLogo {providerId} size="small" />
            <div>
              <a class="record-name" href={'/dashboards/' + encodeURIComponent(providerId)}>{providerName(locale, providerId)}</a>
              {#if data.monthlyCosts.byProvider[providerId]?.length}
                <span class="table-secondary">{t(locale,'providerDashboard.monthSpend')} · {data.monthlyCosts.byProvider[providerId]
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


<style>
  .calendar-breakdown { border-block-start: 1px solid var(--border); padding-block-start: 0.5rem; }
  .calendar-breakdown div { margin-block-end: 0.5rem; }
  .calendar-breakdown dt { font-weight: 600; }
  .calendar-breakdown ul { list-style: none; padding: 0; font-variant-numeric: tabular-nums; }
  .calendar-coverage { display: grid; gap: 0.25rem; margin-block: 0.5rem; }
  .billing-cycles > li { flex-wrap: wrap; }
  .cycle-totals { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: .35rem 1rem; }
  .cycle-totals strong { font-size: 1.15rem; font-variant-numeric: tabular-nums; }
  .health-list > li { display: grid; gap: .55rem; }
  .health-list summary { cursor: pointer; color: var(--muted); font-size: .85rem; }
  .health-list details li { padding-inline: 0; }
</style>
