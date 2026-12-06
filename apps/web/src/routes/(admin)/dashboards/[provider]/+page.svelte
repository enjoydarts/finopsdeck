<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { DashboardWidgetId } from '$lib/dashboard-layout';
  import { dashboardFilterHref, dashboardFilterQuery } from '$lib/dashboard-filters';
  import DashboardScopeFilters from '$lib/ui/DashboardScopeFilters.svelte';
  import DashboardProjectCosts from '$lib/ui/DashboardProjectCosts.svelte';
  import DashboardLayoutEditor from '$lib/ui/DashboardLayoutEditor.svelte';
  import { formatDateTime, formatMoney, formatNumber, formatQuantity, t } from '$lib/i18n';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import ProviderSpendSummary, { billingCyclePeriod } from '$lib/ui/ProviderSpendSummary.svelte';
  import { measurementCompleteness, measurementQuality, measurementSource, metricName, metricUnit, providerName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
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
    images:'providerDashboard.images',stream:'providerDashboard.stream',redis:'providerDashboard.redis',activity:'providerDashboard.activity',
    upstashVector:'providerDashboard.upstashVector',upstashSearch:'providerDashboard.upstashSearch',qstash:'providerDashboard.qstash'
  } as const;
  let sections = $derived(new Map(data.filterState.sections.map(section => [section.id,sectionLabels[section.label]])));
  let pages = $derived.by(() => {
    const {page,totalPages} = data;
    if (totalPages <= 7) return Array.from({length:totalPages},(_,index) => index + 1);
    if (page <= 4) return [1,2,3,4,5,'end-gap',totalPages];
    if (page >= totalPages - 3) return [1,'start-gap',totalPages - 4,totalPages - 3,totalPages - 2,totalPages - 1,totalPages];
    return [1,'start-gap',page - 1,page,page + 1,'end-gap',totalPages];
  });

  let filters = $derived({...data.filterState.filters,from:data.fromDate,to:data.toDate});
  let hidden = $derived.by(() => {
    const fields: Record<string,string> = {};
    if (data.dimensionIncident) fields.dimensionIncident = data.dimensionIncident;
    else if (data.resource) fields.resource = data.resource;
    if (data.resource && selected) fields.connection = selected.id;
    if (data.focusedSpend) fields.evidence = 'spend';
    return fields;
  });
  let clearHref = $derived(Object.keys(hidden).length ? route + '?' + new URLSearchParams(hidden) : route);

  function scopeHref(entry?: typeof visibleResources[number]) {
    const query = dashboardFilterQuery(filters);
    if (entry) {
      query.set('resource',entry.resourceId);
      if (entry.connectionIds.length === 1) query.set('connection',entry.connectionId);
    }
    return route + '?' + query;
  }

  function pageHref(page: number) {
    const query = dashboardFilterQuery(filters);
    query.set('page',String(page));
    if (data.dimensionIncident) query.set('dimensionIncident',data.dimensionIncident);
    else if (data.resource) query.set('resource',data.resource);
    return route + '?' + query + (data.resourceSpendPaged ? '#resource-spend-title' : '#dashboard-charts');
  }

  function displayValue(value: string, currency: string | null, unit: string) {
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) return value;
    const formatted = formatNumber(locale,value,{maximumFractionDigits:100,...(currency ? {style:'currency',currency} : {})});
    return unit ? formatted + ' ' + unit : formatted;
  }

  const panels: Partial<Record<DashboardWidgetId, Snippet>> = {
    providerSpend, resourceSpend, providerCharts
  };
  let visibleWidgets = $derived(data.layout.widgets.filter(widget => widget.visible));
</script>

<svelte:head>
  <title>{provider} · {t(locale,'nav.dashboard')} · {t(locale,'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={dashboardFilterHref('/dashboards',data.filterState.filters)}>{t(locale,'nav.providerDashboards')}</a>
    <div class="provider-identity">
      <ProviderLogo providerId={data.providerId} size="large" />
      <div>
        <h1>{provider}</h1>
        <p class="page-description">{data.resourceName ?? t(locale,'providerDashboard.metricCharts')}</p>
      </div>
    </div>
  </div>
  {#if data.connections.length || data.providerId === 'vercel'}
    <div class="tag-group flex flex-wrap items-center gap-2">
      {#if data.providerId === 'vercel'}
        <a class="button button-secondary" href="/costs/imports/vercel">{t(locale, 'vercelUsage.title')}</a>
      {/if}
      {#if data.providerId === 'cloudflare'}
        {#if data.cloudflareBillingConnectionId}
          <a class="button button-secondary" href={'/connections/' + encodeURIComponent(data.cloudflareBillingConnectionId) + '/cloudflare-billing'}>
            {t(locale, 'cloudflareBilling.title')}
          </a>
        {/if}
        <a class="button button-secondary" data-sveltekit-preload-data="false" href={'/costs?' + new URLSearchParams({
          cloudflareAnomaly: '1', ...(selected ? { cloudflareConnection: selected.id } : {})
        }) + '#cloudflare-cost-anomaly-title'}>{t(locale, 'anomaly.cloudflareTitle')}</a>
        <a class="button button-secondary" href={'/costs/changes?' + new URLSearchParams({
          provider: data.providerId, ...(selected ? { connectionId: selected.id } : {})
        })}>{t(locale, 'costChanges.title')}</a>
      {/if}
      {#if data.providerId === 'upstash' && !data.resource}
        <a class="button button-secondary" data-sveltekit-preload-data="false"
          href={'/costs/upstash-review' + (selected ? '?' + new URLSearchParams({connectionId:selected.id}) : '')}>
          {t(locale,'upstashReview.title')}
        </a>
      {/if}
      {#if selected}
        <ConnectionStatus {locale} providerId={data.providerId} status={selected.status} />
        <a class="button button-secondary" href={'/connections/' + encodeURIComponent(selected.id)}>{t(locale,'common.connection')}</a>
        {#if data.providerId === 'openai' && selected.status !== 'paused'}
          <a class="button button-secondary" href={'/connections/' + encodeURIComponent(selected.id) + '/openai-costs'}>
            {t(locale, 'openaiCost.title')}
          </a>
        {:else if data.providerId === 'neon'}
          <a class="button button-secondary" href={'/connections/' + encodeURIComponent(selected.id) + '/neon-compute'}>
            {t(locale, 'neonCompute.title')}
          </a>
          <a class="button button-secondary" href={'/connections/' + encodeURIComponent(selected.id) + '/neon-free-compute'}>
            {t(locale, 'neonFree.title')}
          </a>
        {/if}
      {:else if data.connections.length}
        <a class="button button-secondary" href="/connections">{t(locale,'nav.connections')}</a>
      {:else}
        <a class="button button-primary" href={'/connections/new/' + encodeURIComponent(data.providerId)}>{t(locale,'providers.openConnection')}</a>
      {/if}
    </div>
  {:else}
    <a class="button button-primary" href={'/connections/new/' + encodeURIComponent(data.providerId)}>{t(locale,'providers.openConnection')}</a>
  {/if}
</header>

{#if data.layoutEditable}
  {#key data.providerId + ':' + data.layout.revision}
    <DashboardLayoutEditor layout={data.layout} {locale} kind="provider" query={data.layoutQuery}
      saved={data.layoutSaved} feedback={form?.layoutError ?? null} />
  {/key}
{/if}

{#if data.connections.length}
  <div id="dashboard-charts">
    <DashboardScopeFilters state={data.filterState} defaultDates={{from:data.projectCosts?.from ?? data.fromDate,to:data.projectCosts?.to ?? data.toDate}} {locale} {route} {clearHref} {hidden}
      allowProject={!data.resource && !data.focusedSpend} hint="dashboardFilters.providerHint" />
    {#if data.resource}
      <a class="back-link" href={scopeHref()}>{t(locale,'providerDashboard.allResources')}</a>
    {/if}
  </div>
{/if}
{#if !data.connections.length}
  <p class="panel panel-empty">{t(locale, 'dashboard.emptyDescription')}</p>
{/if}
{#if data.filterState.invalid || (!filters.project && data.invalidRange)}
  {#if !data.filterState.invalid}
    <p class="panel panel-empty" role="alert">{t(locale,'history.invalidRange')}</p>
  {/if}
{:else if filters.project}
  {#if data.projectCosts}
    <DashboardProjectCosts report={data.projectCosts} {locale} {timeZone} />
  {:else}
    <p class="panel panel-empty">{t(locale,'dashboardFilters.projectResourceHint')}</p>
  {/if}
{:else}
  {#each visibleWidgets as widget (widget.id)}
    <div data-dashboard-widget={widget.id}>
      {#if data.connections.length}
        {@render panels[widget.id]?.()}
      {/if}
    </div>
  {:else}
    <p class="panel panel-empty">{t(locale, 'dashboardLayout.empty')}</p>
  {/each}
{/if}

{#snippet providerSpend()}
  <ProviderSpendSummary {locale} {timeZone} providerId={data.providerId} spend={data.spend}
    connections={data.connections} {resourceNames} />
{/snippet}

{#snippet resourceSpend()}
  {#if !data.resource && (visibleResources.length || data.resourceSpendPaged)}
    <section class="panel" aria-labelledby="resource-spend-title">
      <header class="panel-heading"><h2 id="resource-spend-title">{t(locale,'providerDashboard.resourceSpend')}</h2></header>
      {#if !visibleResources.length}
        <p class="panel-empty">{t(locale,'providerDashboard.noSeries')}</p>
      {:else}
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
                  {#if data.providerId === 'upstash'}
                    <span class="table-secondary">{t(locale,'providerDashboard.reported')}</span>
                  {/if}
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
      {/if}
    </section>
    {#if data.resourceSpendPaged}
      {@render pagination()}
    {/if}
  {/if}
{/snippet}

{#snippet providerCharts()}
  {#if !data.groups.length}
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
  {@render pagination()}
{/snippet}

{#snippet pagination()}
  {#if data.totalPages > 1}
    <nav class="chart-pagination" aria-label={t(locale, data.resourceSpendPaged ? 'providerDashboard.resourceSpend' : 'providerDashboard.chartPages')}>
      <p class="table-secondary">{t(locale,'providerDashboard.pageStatus',{
        page:formatNumber(locale,data.page),pages:formatNumber(locale,data.totalPages)
      })}</p>
      <ul class="pagination-controls" role="list">
        <li>
          {#if data.page > 1}
            <a class="button button-secondary pagination-arrow" href={pageHref(data.page - 1)} rel="prev"
              aria-label={t(locale,'projects.previous')}><span aria-hidden="true">‹</span></a>
          {:else}
            <button class="button button-secondary pagination-arrow" type="button" disabled
              aria-label={t(locale,'projects.previous')}><span aria-hidden="true">‹</span></button>
          {/if}
        </li>
        {#each pages as item (item)}
          <li>
            {#if typeof item === 'number'}
              {@const number = formatNumber(locale,item)}
              <a class={['button',item === data.page ? 'button-primary' : 'button-secondary']} href={pageHref(item)}
                aria-current={item === data.page ? 'page' : undefined}
                aria-label={t(locale,'providerDashboard.numberedPage',{page:number})}>{number}</a>
            {:else}
              <span class="pagination-gap" aria-hidden="true">…</span>
            {/if}
          </li>
        {/each}
        <li>
          {#if data.page < data.totalPages}
            <a class="button button-secondary pagination-arrow" href={pageHref(data.page + 1)} rel="next"
              aria-label={t(locale,'projects.next')}><span aria-hidden="true">›</span></a>
          {:else}
            <button class="button button-secondary pagination-arrow" type="button" disabled
              aria-label={t(locale,'projects.next')}><span aria-hidden="true">›</span></button>
          {/if}
        </li>
      </ul>
    </nav>
  {/if}
{/snippet}

<style>
  [data-dashboard-widget] { display: contents; }
  [data-dashboard-widget] > :global(*) { min-inline-size: 0; }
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
  #dashboard-charts, #resource-spend-title { scroll-margin-block-start: 5rem; }
  .chart-pagination { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .5rem 1rem; }
  .chart-pagination p { margin: 0; }
  .pagination-controls { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem; list-style: none; padding: 0; margin: 0; }
  .pagination-controls .button { min-inline-size: 2.5rem; padding-inline: .4rem; font-variant-numeric: tabular-nums; }
  .pagination-controls .pagination-arrow { font-size: 1.25rem; line-height: 1; }
  .pagination-controls button:disabled { opacity: .45; cursor: default; }
  .pagination-gap { display: block; padding-inline: .15rem; color: var(--muted); }
  @media (max-width: 540px) {
    .pagination-controls .button { min-inline-size: 2rem; min-block-size: 2.25rem; }
  }
</style>
