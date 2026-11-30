<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, formatQuantity, t } from '$lib/i18n';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import ProviderSpendSummary, { billingCyclePeriod } from '$lib/ui/ProviderSpendSummary.svelte';
  import { measurementCompleteness, measurementQuality, measurementSource, metricName, metricUnit, providerName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let {data}: PageProps = $props();
  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let provider = $derived(providerName(locale,data.providerId));
  let route = $derived('/dashboards/' + encodeURIComponent(data.providerId));
  let selected = $derived(data.selected);
  let visibleResources = $derived(data.resources.filter(entry => entry.scope === 'resource'));
  let resourceNames = $derived(Object.fromEntries(visibleResources.flatMap(entry => entry.connectionIds.map(id =>
    [JSON.stringify([id,entry.resourceId]),entry.resourceName]))));
  const sectionLabels = {
    billing:'providerDashboard.billing',balance:'providers.capabilityBalance',usage:'usage.title',resources:'providerDashboard.resources',
    limits:'providers.capabilityQuota',other:'providerDashboard.otherMetrics',workers:'providerDashboard.workers',d1:'providerDashboard.d1',
    r2:'providerDashboard.r2',kv:'providerDashboard.kv',workersAi:'providerDashboard.workersAi',vectorize:'providerDashboard.vectorize',
    images:'providerDashboard.images',stream:'providerDashboard.stream',redis:'providerDashboard.redis',activity:'providerDashboard.activity'
  } as const;
  let sections = $derived(new Map(data.sections.map(section => [section.id,sectionLabels[section.label]])));

  function scopeHref(entry?: typeof visibleResources[number]) {
    const query = new URLSearchParams({from:data.fromDate,to:data.toDate});
    if (data.section) query.set('section',data.section);
    if (selected) query.set('connection',selected.id);
    if (entry) {
      query.set('resource',entry.resourceId);
      if (entry.connectionIds.length === 1) query.set('connection',entry.connectionId);
    }
    return route + '?' + query;
  }

  function pageHref(page: number) {
    const query = new URLSearchParams({from:data.fromDate,to:data.toDate,page:String(page)});
    if (selected) query.set('connection',selected.id);
    if (data.section) query.set('section',data.section);
    if (data.resource) query.set('resource',data.resource);
    return route + '?' + query;
  }

  function displayValue(value: string, currency: string | null, unit: string) {
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) return value;
    if (currency) return formatNumber(locale,value,{style:'currency',currency,maximumFractionDigits:100});
    const formatted = formatNumber(locale,value,{maximumFractionDigits:100});
    return unit ? formatted + ' ' + unit : formatted;
  }
</script>

<svelte:head>
  <title>{provider} · {t(locale,'nav.dashboard')} · {t(locale,'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/dashboards">{t(locale,'nav.providerDashboards')}</a>
    <div class="provider-identity">
      <ProviderLogo providerId={data.providerId} size="large" />
      <div>
        <h1>{provider}</h1>
        <p class="page-description">{data.resourceName ?? t(locale,'providerDashboard.metricCharts')}</p>
      </div>
    </div>
  </div>
  {#if selected}
    <div class="tag-group flex flex-wrap items-center gap-2">
      <ConnectionStatus {locale} providerId={data.providerId} status={selected.status} />
      <a class="button button-secondary" href={'/connections/' + encodeURIComponent(selected.id)}>{t(locale,'common.connection')}</a>
    </div>
  {:else if data.connections.length}
    <a class="button button-secondary" href="/connections">{t(locale,'nav.connections')}</a>
  {:else}
    <a class="button button-primary" href={'/connections/new/' + encodeURIComponent(data.providerId)}>{t(locale,'providers.openConnection')}</a>
  {/if}
</header>

{#if !data.connections.length}
  <p class="panel panel-empty">{t(locale,'dashboard.emptyDescription')}</p>
{:else}
  <ProviderSpendSummary {locale} {timeZone} providerId={data.providerId} spend={data.spend}
    connections={data.connections} {resourceNames} />

  {#if !data.resource && visibleResources.length}
    <section class="panel" aria-labelledby="resource-spend-title">
      <header class="panel-heading"><h2 id="resource-spend-title">{t(locale,'providerDashboard.resourceSpend')}</h2></header>
      <ul class="record-list resource-spend">
        {#each visibleResources as entry (JSON.stringify([entry.connectionId,entry.resourceId]))}
          {@const cost = data.spend.resources.find(row => row.resourceId === entry.resourceId && entry.connectionIds.includes(row.connectionId))}
          {@const reported = data.spend.reported.filter(row => row.coverage === 'resource' && row.resourceId === entry.resourceId && entry.connectionIds.includes(row.connectionId))}
          <li data-resource-spend={entry.resourceId}>
            <div>
              <a class="record-name" href={scopeHref(entry)}>{entry.resourceName}</a>
              <span class="table-secondary" title={entry.resourceId}>{entry.resourceId}</span>
              {#if data.connections.length > 1 && entry.connectionIds.length === 1}
                <span class="table-secondary">{data.connections.find(connection => connection.id === entry.connectionId)?.label} · {entry.connectionId.slice(0,8)}</span>
              {/if}
            </div>
            <div class="resource-amounts">
              {#if cost?.totals.length}
                {#each cost.totals as total (total.currency)}
                  <div><strong>{formatMoney(locale,total.currency,total.amount)}</strong> <small>{total.currency}</small></div>
                {/each}
              {:else if reported.length}
                <span class="table-secondary">{t(locale,'providerDashboard.reported')}</span>
                {#each reported as row (JSON.stringify([row.metricId,row.currency]))}
                  <div>
                    <strong>{formatMoney(locale,row.currency,row.amount)}</strong> <small>{row.currency}</small>
                    <span class="table-secondary">{metricName(locale,{providerId:data.providerId,metricId:row.metricId})}</span>
                  </div>
                {/each}
              {:else}
                <span class="table-secondary">{t(locale,'providerDashboard.noResourceCosts')}</span>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  <form class="panel filter-bar" action={route} method="GET" aria-label={t(locale,'common.filters')}>
    {#if data.resource}
      <input type="hidden" name="resource" value={data.resource} />
      {#if selected}<input type="hidden" name="connection" value={selected.id} />{/if}
      <a href={scopeHref()}>{t(locale,'providerDashboard.allResources')}</a>
    {:else}
      <label class="field">
        <span>{t(locale,'common.connection')}</span>
        <select name="connection" value={selected?.id ?? ''}>
          <option value="">{t(locale,'common.all')}</option>
          {#each data.connections as connection (connection.id)}
            <option value={connection.id}>{connection.label} · {connection.id.slice(0,8)}</option>
          {/each}
        </select>
      </label>
    {/if}
    <label class="field">
      <span>{t(locale,'providerDashboard.metricGroup')}</span>
      <select name="section" value={data.section ?? ''}>
        <option value="">{t(locale,'common.all')}</option>
        {#each data.sections as section (section.id)}
          <option value={section.id}>{t(locale,sectionLabels[section.label])}</option>
        {/each}
      </select>
    </label>
    <label class="field">
      <span>{t(locale,'common.from')}</span>
      <input type="date" name="from" value={data.fromDate} required />
    </label>
    <label class="field">
      <span>{t(locale,'common.to')}</span>
      <input type="date" name="to" value={data.toDate} required />
    </label>
    <button class="button button-secondary" type="submit">{t(locale,'common.apply')}</button>
  </form>

  {#if data.invalidRange}
    <p class="panel panel-empty" role="alert">{t(locale,'history.invalidRange')}</p>
  {:else if !data.groups.length}
    <p class="panel panel-empty">{t(locale,'providerDashboard.noSeries')}</p>
  {/if}

  {#each data.groups as group, index (JSON.stringify([group.connectionId,group.resourceId,group.scope]))}
    <section class="metric-section" aria-labelledby={'metric-scope-' + index} data-dashboard-resource={group.resourceId}>
      <h2 id={'metric-scope-' + index}>{group.scope === 'resource' ? group.resourceName : t(locale,'providerDashboard.accountMetrics')}</h2>
      {#if group.scope === 'account' && data.connections.length > 1}
        <p class="chart-meta">{data.connections.find(connection => connection.id === group.connectionId)?.label} · {group.connectionId.slice(0,8)}</p>
      {/if}
      <div class="chart-grid">
        {#each group.series as series (series.id)}
          {@const latest = series.samples.at(-1)}
          {@const periodStart = series.kind === 'cost' && series.grain === 'monthly' ? latest?.periodStart : null}
          {@const name = metricName(locale,{providerId:data.providerId,metricId:series.metricId})}
          {@const unit = metricUnit(locale,series)}
          {@const binaryOrTime = !series.currency && (series.unit === 'bytes' || series.unit === 'ms') ? series.unit : null}
          <article class="panel chart-card" data-metric-id={series.metricId} data-currency={series.currency}
            data-series-resource={series.resourceId} data-series-period-start={periodStart}>
            <header>
              <h3>{name}</h3>
              {#if periodStart}
                <p class="chart-meta">{@render billingCyclePeriod(locale,periodStart,latest?.periodEnd ?? null)}</p>
              {/if}
              <p class="chart-meta">
                {t(locale,sections.get(series.section) ?? 'providerDashboard.otherMetrics')}
                · {measurementQuality(locale,series.quality)} · {measurementSource(locale,series.source)}
              </p>
            </header>
            {#if latest}
              <strong class="headline-value" title={displayValue(latest.value,series.currency,unit)}>
                {binaryOrTime ? formatQuantity(locale,latest.value,binaryOrTime) : displayValue(latest.value,series.currency,unit)}
              </strong>
              <p class="chart-meta">
                <time datetime={latest.observedAt}>{formatDateTime(locale,timeZone,latest.observedAt)}</time>
                · {measurementCompleteness(locale,latest.completeness)}
              </p>
              {#if latest.resetAt}
                <p class="chart-meta">{t(locale,'metric.resetAt')} · <time datetime={latest.resetAt}>{formatDateTime(locale,timeZone,latest.resetAt)}</time></p>
              {/if}
              <MetricTimeSeries {locale} {timeZone} label={name} mode={series.mode} grain={series.grain} samples={series.samples}
                formatAxisValue={binaryOrTime ? (value) => formatQuantity(locale,value,binaryOrTime) : undefined}
                formatValue={(value) => displayValue(value,series.currency,unit)} />
              {#if series.capped}
                <p class="chart-meta">{t(locale,'providerDashboard.latestSamples',{count:formatNumber(locale,series.samples.length)})}</p>
              {/if}
            {/if}
          </article>
        {/each}
      </div>
    </section>
  {/each}
  {#if !data.invalidRange && (data.page > 1 || data.hasNext)}
    <nav class="filter-bar" aria-label={t(locale,'providerDashboard.metricCharts')}>
      {#if data.page > 1}<a class="button button-secondary" href={pageHref(data.page - 1)}>{t(locale,'projects.previous')}</a>{/if}
      {#if data.hasNext}<a class="button button-secondary" href={pageHref(data.page + 1)}>{t(locale,'projects.next')}</a>{/if}
    </nav>
  {/if}
{/if}

<style>
  .metric-section { margin-block: 1.5rem; }
  .metric-section h2 { margin-block: 0 .7rem; font-size: 1.15rem; }
  .chart-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,24rem),1fr)); gap: 1rem; }
  .chart-card { display: grid; align-content: start; min-width: 0; padding: 1rem; gap: .37rem; }
  .chart-card h3 { margin: 0; overflow-wrap: anywhere; font-size: 1rem; }
  .chart-card .headline-value { display: block; font-size: 1.3rem; overflow-wrap: anywhere; }
  .chart-meta { margin: 0; color: var(--text-muted); font-size: .82rem; overflow-wrap: anywhere; }
  .resource-spend > li { overflow-wrap: anywhere; }
  .resource-amounts { text-align: end; }
  .resource-amounts strong { font-variant-numeric: tabular-nums; }
  .metric-section h2 { overflow-wrap: anywhere; }
</style>
