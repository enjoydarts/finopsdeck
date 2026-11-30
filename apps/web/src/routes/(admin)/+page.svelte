<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, t } from '$lib/i18n';
  import ObservationChart from '$lib/ui/ObservationChart.svelte';
  import Observations from '$lib/ui/Observations.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { connectionStatus, metricName, metricValue, providerName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const billingTimeZone = 'UTC';

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let chartMetrics = $derived(data.history.length ? data.history : data.metrics);
  let chartKind: 'cost' | 'balance' = $derived(chartMetrics.some((row) => row.kind === 'cost' && row.currency)
    || !chartMetrics.some((row) => row.kind === 'balance' && row.currency) ? 'cost' : 'balance');
  let realMetrics = $derived(data.metrics.filter((row) => row.source === 'api'));
  let syntheticCount = $derived(data.metrics.filter((row) => row.source === 'fixture').length);
  let collected = $derived(new Set(data.metrics.map((row) => row.connectionId)));
  let missing = $derived(data.connections.filter((connection) => !collected.has(connection.id)).length);
  let latest = $derived(data.metrics.reduce<string | null>(
    (current, row) => !current || row.observedAt > current ? row.observedAt : current, null));
  let connected = $derived(data.connections.filter((connection) => connection.status === 'connected').length);
  let openAlerts = $derived(data.alerts.filter((alert) => !alert.resolvedAt).length);
  let loneForecast = $derived(data.forecasts.length === 1 ? data.forecasts[0]?.forecast : null);
  let billedMonth = $derived(new Intl.DateTimeFormat(locale, {month:'long', year:'numeric',timeZone:billingTimeZone})
    .format(new Date(data.billed.periodStart)));

  let headlines = $derived([
    { label: 'dashboard.estimated', rows: realMetrics.filter((row) => row.kind === 'cost' && row.quality === 'estimated') },
    { label: 'dashboard.balance', rows: realMetrics.filter((row) => row.kind === 'balance') }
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

<dl class="panel overview-facts">
  <div>
    <dt>{t(locale, 'dashboard.latest')}</dt>
    <dd>
      {#if latest}
        <time datetime={latest}>{formatDateTime(locale, timeZone, latest)}</time>
      {:else}
        {t(locale, 'common.emptyValue')}
      {/if}
    </dd>
  </div>
  <div>
    <dt>{t(locale, 'common.currency')}</dt>
    <dd><a href="/settings" title={t(locale, 'settings.currencyHint')}>{data.settings.displayCurrency}</a></dd>
  </div>
  <div>
    <dt>{t(locale, 'dashboard.connectionCount')}</dt>
    <dd><a href="/connections">{formatNumber(locale, connected)}</a></dd>
  </div>
</dl>

<section aria-label={t(locale, 'dashboard.qualityBreakdown')} class="headline-grid">
  <article class="panel headline">
    <h2>{t(locale, 'dashboard.collectedBilling')}</h2>
    <p class="headline-period">{billedMonth} · {billingTimeZone}</p>
    {#each data.billed.totals as total (total.currency)}
      <p class="headline-value">{formatMoney(locale, total.currency, total.amount)}</p>
    {:else}
      <p class="headline-value">{t(locale, 'common.emptyValue')}</p>
    {/each}
    <p class="headline-caption">{t(locale, 'dashboard.billingCoverage', {
      covered: formatNumber(locale, data.billed.coveredConnections), all: formatNumber(locale, data.billed.connections)
    })}</p>
    {#if data.billed.latest}
      <p class="headline-period">
        {t(locale, 'dashboard.latest')} · <time datetime={data.billed.latest}>{formatDateTime(locale, timeZone, data.billed.latest)}</time>
      </p>
    {/if}
  </article>
  {#each headlines as item (item.label)}
    {@const row = item.rows.length === 1 ? item.rows[0] : undefined}
    <article class="panel headline">
      <h2>{t(locale, item.label)}</h2>
      <p class="headline-value">
        {row ? metricValue(locale, row) : t(locale, 'common.emptyValue')}
      </p>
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
    <p class="headline-value">{loneForecast
      ? formatMoney(locale, loneForecast.currency, loneForecast.amount)
      : t(locale, 'common.emptyValue')}</p>
    <a href="/costs#forecast-title" class="headline-caption">{t(locale, 'forecast.details')}</a>
  </article>
</section>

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

<Observations {locale} {timeZone} rows={data.metrics} title={t(locale, 'dashboard.metrics')}
  emptyText={t(locale, 'dashboard.emptyDescription')} />

<section class="panel" aria-labelledby="health-title">
  <header class="panel-heading">
    <h2 id="health-title">{t(locale, 'dashboard.connectionHealth')}</h2>
    <a href="/connections">{t(locale, 'dashboard.viewConnections')}</a>
  </header>
  {#if data.connections.length}
    <ul class="record-list">
      {#each data.connections as connection (connection.id)}
        {@const quota = data.quotaLeaders[connection.id]}
        <li>
          <div class="provider-identity">
            <ProviderLogo providerId={connection.providerId} size="small" />
            <div>
              <a class="record-name" href={'/connections/' + encodeURIComponent(connection.id)}>{connection.label}</a>
              <span class="table-secondary">{providerName(locale, connection.providerId)}</span>
              {#if data.billed.byConnection[connection.id]?.length}
                <span class="table-secondary">{t(locale, 'dashboard.collectedBilling')} · {data.billed.byConnection[connection.id]
                  .map((total) => formatMoney(locale,total.currency,total.amount)).join(' · ')}</span>
              {/if}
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
              {/if}
            </div>
          </div>
          <span class={['tag', connection.status === 'connected' ? 'tag-good' : 'tag-neutral']}>
            {connectionStatus(locale, connection.status)}
          </span>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="panel-empty">{t(locale, 'connections.empty')}</p>
  {/if}
</section>
