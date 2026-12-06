<script lang="ts">
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { divideDecimal } from '../../../../../../../../packages/pricing/src/decimal.ts';
  import type { PageProps } from './$types';

  let {data}:PageProps = $props();
  const locale = $derived(data.locale);
  const allowance = $derived(data.allowance);
  const pages = $derived(Math.max(1,Math.ceil(allowance.total / allowance.limit)));
  const connectionHref = $derived('/connections/' + encodeURIComponent(data.connection.id));

  const forecastKeys = {
    exhausted:'neonFree.exhausted',
    insufficient_evidence:'neonFree.insufficient',
    no_growth:'neonFree.noGrowth',
    outside_cycle:'neonFree.outsideCycle'
  } as const;

  const pageNumbers = $derived.by(()=>{
    const first = Math.max(1,Math.min(allowance.page - 2,pages - 4));
    return Array.from({length:Math.min(pages - first + 1,5)},(_,index)=>first + index);
  });

  const hours = (value:string) => formatNumber(locale,divideDecimal(value,'3600'),{maximumFractionDigits:4});
  const percent = (value:string) => formatNumber(locale,divideDecimal(value,'100'),{style:'percent',maximumFractionDigits:2});
  const timestamp = (value:string) => formatDateTime(locale,data.settings.timeZone,value);
</script>

<svelte:head>
  <title>{t(locale,'neonFree.title')} · {t(locale,'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={connectionHref}>{data.connection.label}</a>
    <div class="provider-identity">
      <ProviderLogo providerId="neon" size="large" />
      <div>
        <h1>{t(locale,'neonFree.title')}</h1>
        <p class="page-description">{t(locale,'neonFree.scope')}</p>
      </div>
    </div>
  </div>
  <a class="button button-secondary" href={connectionHref + '/neon-free-storage'}>{t(locale,'neonStorage.title')}</a>
</header>

{#snippet time(value:string)}
  <time datetime={value}>{timestamp(value)}</time>
{/snippet}

{#if allowance.plan !== 'free' || !allowance.inventoryComplete}
  <p class="panel panel-empty" role="status" data-neon-free-state={allowance.plan}>
    {t(locale,allowance.plan === 'other' ? 'neonFree.planRequired' : 'neonFree.pending')}
  </p>
{:else}
  {#if allowance.rows.length}
    <div class="allowance-grid">
      {#each allowance.rows as row (row.resourceId)}
        {@const report = row.report?.state === 'ready' ? row.report : null}
        <article class="panel" data-neon-free-project={row.resourceId}>
          <header class="panel-heading">
            <div><h2><bdi>{row.name}</bdi></h2></div>
          </header>
          {#if report}
            <div class="usage-headline">
              <strong class="headline-value" data-neon-free-used={report.usedCuSeconds}>
                <bdi>{hours(report.usedCuSeconds)}</bdi>
              </strong>
              <span>{t(locale,'neonFree.usedOf',{limit:hours(report.limitCuSeconds)})}</span>
            </div>
            <meter min="0" max="100" value={Math.min(100,Number(report.percentUsed))}
              aria-label={t(locale,'neonFree.consumed')} class="usage-meter"></meter>
            <dl class="overview-facts quota-facts">
              <div>
                <dt>{t(locale,'neonFree.consumed')}</dt>
                <dd><bdi>{percent(report.percentUsed)}</bdi></dd>
              </div>
              <div>
                <dt>{t(locale,'neonFree.remaining')}</dt>
                <dd><bdi>{hours(report.remainingCuSeconds)}</bdi> {t(locale,'neonFree.cuHours')}</dd>
              </div>
              <div>
                <dt>{t(locale,'neonFree.reset')}</dt>
                <dd>{@render time(report.resetAt)}</dd>
              </div>
              <div>
                <dt>{t(locale,'connections.lastObservation')}</dt>
                <dd>{@render time(report.observedAt)}</dd>
              </div>
              {#if report.configuredLimitCuSeconds !== null}
                <div>
                  <dt>{t(locale,'neonFree.configuredLimit')}</dt>
                  <dd><bdi>{hours(report.configuredLimitCuSeconds)}</bdi> {t(locale,'neonFree.cuHours')}</dd>
                </div>
              {/if}
            </dl>
            <div class="forecast-reading" data-neon-free-forecast={report.forecast.state}>
              {#if report.forecast.state === 'estimated'}
                <strong>{t(locale,'neonFree.estimate')}</strong>
                <span>{@render time(report.forecast.estimatedAt)}</span>
                {#if report.forecast.latestAt}
                  <p class="panel-note">{t(locale,'forecast.rangeAmounts',{
                    low:timestamp(report.forecast.earliestAt),high:timestamp(report.forecast.latestAt)
                  })}</p>
                {:else}
                  <p class="panel-note">{t(locale,'neonFree.fastest',{date:timestamp(report.forecast.earliestAt)})}</p>
                {/if}
              {:else}
                <p>{t(locale,forecastKeys[report.forecast.state])}</p>
              {/if}
            </div>
            {#if row.samples.length}
              {@const label = t(locale,'neonFree.history')}
              <MetricTimeSeries {locale} timeZone={data.settings.timeZone} {label} disclosureLabel={label}
                mode="line" grain="daily" samples={row.samples.map(sample=>({
                  at:sample.observedAt,value:sample.usedCuSeconds,calendarDate:false
                }))} formatValue={value=>hours(value) + ' ' + t(locale,'neonFree.cuHours')} />
            {/if}
          {:else}
            <p class="panel-note">{t(locale,'neonFree.projectMissing')}</p>
          {/if}
        </article>
      {/each}
    </div>
  {:else}
    <p class="panel panel-empty">{t(locale,'providerDashboard.noSeries')}</p>
  {/if}

  {#if pages > 1}
    <nav class="pagination" aria-label={t(locale,'neonFree.pagination')}>
      <p class="table-secondary">{t(locale,'providerDashboard.pageStatus',{
        page:formatNumber(locale,allowance.page),pages:formatNumber(locale,pages)
      })}</p>
      <ul class="pagination-controls" role="list">
        {#if allowance.page > 1}
          <li><a class="button button-secondary pagination-arrow" href={'?page=' + (allowance.page - 1)} rel="prev"
            aria-label={t(locale,'projects.previous')}><span aria-hidden="true">‹</span></a></li>
        {/if}
        {#each pageNumbers as page (page)}
          <li><a class={['button',page === allowance.page ? 'button-primary' : 'button-secondary']} href={'?page=' + page}
            aria-current={page === allowance.page ? 'page' : undefined}
            aria-label={t(locale,'providerDashboard.numberedPage',{page:formatNumber(locale,page)})}>{formatNumber(locale,page)}</a></li>
        {/each}
        {#if allowance.hasNext}
          <li><a class="button button-secondary pagination-arrow" href={'?page=' + (allowance.page + 1)} rel="next"
            aria-label={t(locale,'projects.next')}><span aria-hidden="true">›</span></a></li>
        {/if}
      </ul>
    </nav>
  {/if}
{/if}

<p class="panel-note source">
  <a href="https://neon.com/docs/introduction/plans#what-are-the-limits-and-quotas-for-the-free-plan">
    {t(locale,'neonFree.planSource')}
  </a>
</p>

<style>
  .allowance-grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit,minmax(min(100%,21rem),1fr)); }
  article { min-inline-size: 0; }
  .usage-headline { display: flex; flex-wrap: wrap; gap: .5rem; align-items: baseline; margin-block-start: .8rem; }
  .usage-meter { display: block; inline-size: 100%; max-inline-size: 25rem; margin-block: .45rem .85rem; accent-color: var(--chart-1); }
  .quota-facts { overflow-wrap: anywhere; }
  .forecast-reading { display: grid; gap: .25rem; margin-block-start: .8rem; }
  .forecast-reading p, .forecast-reading span { margin: 0; }
  .source { margin-block: .8rem; }
</style>
