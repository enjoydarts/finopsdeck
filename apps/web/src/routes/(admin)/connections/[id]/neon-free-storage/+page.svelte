<script lang="ts">
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { divideDecimal } from '../../../../../../../../packages/pricing/src/decimal.ts';
  import type { PageProps } from './$types';

  let {data}:PageProps = $props();
  const locale = $derived(data.locale);
  const storage = $derived(data.storage);
  const connectionHref = $derived('/connections/' + encodeURIComponent(data.connection.id));
  const pages = $derived(Math.max(1,Math.ceil(storage.total / storage.limit)));
  const pageNumbers = $derived.by(()=>{
    const first = Math.max(1,Math.min(storage.page - 2,pages - 4));
    return Array.from({length:Math.min(pages - first + 1,5)},(_,index)=>first + index);
  });

  const forecastKeys = {
    exhausted:'neonStorage.exhausted',
    insufficient_evidence:'neonFree.insufficient',
    no_growth:'neonStorage.noGrowth',
    beyond_horizon:'neonStorage.beyondHorizon'
  } as const;

  function exactSize(value:string) {
    const bytes = BigInt(value);
    const [unit,scale] = bytes >= 1_000_000_000n ? ['gigabyte','1000000000'] :
      bytes >= 1_000_000n ? ['megabyte','1000000'] : bytes >= 1000n ? ['kilobyte','1000'] : ['byte','1'];
    return formatNumber(locale,divideDecimal(value,scale),{style:'unit',unit,maximumFractionDigits:3});
  }

  const percent = (value:string) => formatNumber(locale,divideDecimal(value,'100'),{style:'percent',maximumFractionDigits:2});
  const timestamp = (value:string) => formatDateTime(locale,data.settings.timeZone,value);
  type Usage = {usedBytes:string;limitBytes:string;remainingBytes:string;percentUsed:string;observedAt:string};
</script>

<svelte:head>
  <title>{t(locale,'neonStorage.title')} · {t(locale,'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={connectionHref}>{data.connection.label}</a>
    <div class="provider-identity">
      <ProviderLogo providerId="neon" size="large" />
      <div>
        <h1>{t(locale,'neonStorage.title')}</h1>
        <p class="page-description">{t(locale,'neonStorage.scope')}</p>
      </div>
    </div>
  </div>
  <a class="button button-secondary" href={connectionHref + '/neon-free-compute'}>{t(locale,'neonFree.title')}</a>
</header>

{#snippet time(value:string)}
  <time datetime={value}>{timestamp(value)}</time>
{/snippet}

{#snippet usage(value:Usage)}
  <div class="usage-headline">
    <strong class="headline-value" data-neon-storage-used={value.usedBytes}><bdi>{exactSize(value.usedBytes)}</bdi></strong>
    <span>{t(locale,'neonStorage.usedOf',{limit:exactSize(value.limitBytes)})}</span>
  </div>
  <meter min="0" max="100" value={Math.min(100,Number(value.percentUsed))}
    aria-label={t(locale,'neonFree.consumed')} class="usage-meter"></meter>
  <dl class="overview-facts quota-facts">
    <div>
      <dt>{t(locale,'neonFree.consumed')}</dt>
      <dd><bdi>{percent(value.percentUsed)}</bdi></dd>
    </div>
    <div>
      <dt>{t(locale,'neonFree.remaining')}</dt>
      <dd><bdi>{exactSize(value.remainingBytes)}</bdi></dd>
    </div>
    <div>
      <dt>{t(locale,'connections.lastObservation')}</dt>
      <dd>{@render time(value.observedAt)}</dd>
    </div>
  </dl>
{/snippet}

{#if storage.plan !== 'free' || !storage.inventoryComplete}
  <p class="panel panel-empty" role="status" data-neon-storage-state={storage.plan}>
    {t(locale,storage.plan === 'other' ? 'neonFree.planRequired' : 'neonFree.pending')}
  </p>
{:else}
  <section class="panel organization" aria-labelledby="neon-storage-organization" data-neon-storage-organization>
    <header class="panel-heading"><h2 id="neon-storage-organization">{t(locale,'neonStorage.organization')}</h2></header>
    {#if storage.organization}
      {@render usage(storage.organization)}
    {:else}
      <p class="panel-note">{t(locale,'neonStorage.organizationUnavailable')}</p>
    {/if}
  </section>

  {#if storage.rows.length}
    <div class="storage-grid">
      {#each storage.rows as row (row.resourceId)}
        <article class="panel" data-neon-storage-project={row.resourceId}>
          <header class="panel-heading"><h2><bdi>{row.name}</bdi></h2></header>
          {#if row.report}
            {@render usage(row.report)}
            <div class="forecast-reading" data-neon-storage-forecast={row.report.forecast.state}>
              {#if row.report.forecast.state === 'estimated'}
                <strong>{t(locale,'neonFree.estimate')}</strong>
                <span>{@render time(row.report.forecast.estimatedAt)}</span>
                {#if row.report.forecast.latestAt}
                  <p class="panel-note">{t(locale,'forecast.rangeAmounts',{
                    low:timestamp(row.report.forecast.earliestAt),high:timestamp(row.report.forecast.latestAt)
                  })}</p>
                {:else}
                  <p class="panel-note">{t(locale,'neonFree.fastest',{date:timestamp(row.report.forecast.earliestAt)})}</p>
                {/if}
              {:else}
                <p>{t(locale,forecastKeys[row.report.forecast.state])}</p>
              {/if}
            </div>
            <details class="branch-breakdown">
              <summary>{t(locale,'neonStorage.branches')}</summary>
              <table aria-label={t(locale,'neonStorage.branches')}>
                <thead><tr><th scope="col">{t(locale,'neonStorage.branch')}</th><th scope="col">{t(locale,'neonStorage.logicalSize')}</th></tr></thead>
                <tbody>
                  {#each row.report.branches as branch (branch.id)}
                    <tr><th scope="row"><bdi>{branch.name}</bdi></th><td><bdi>{exactSize(branch.logicalBytes)}</bdi></td></tr>
                  {/each}
                </tbody>
              </table>
            </details>
            {#if row.samples.length}
              {@const label = t(locale,'neonStorage.history')}
              <MetricTimeSeries {locale} timeZone={data.settings.timeZone} {label} disclosureLabel={label}
                mode="line" grain="daily" samples={row.samples.map(sample=>({
                  at:sample.observedAt,value:sample.usedBytes,calendarDate:false
                }))} formatValue={exactSize} />
            {/if}
          {:else}
            <p class="panel-note">{t(locale,'neonStorage.projectUnavailable')}</p>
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
        page:formatNumber(locale,storage.page),pages:formatNumber(locale,pages)
      })}</p>
      <ul class="pagination-controls" role="list">
        {#if storage.page > 1}
          <li><a class="button button-secondary pagination-arrow" href={'?page=' + (storage.page - 1)} rel="prev"
            aria-label={t(locale,'projects.previous')}><span aria-hidden="true">‹</span></a></li>
        {/if}
        {#each pageNumbers as page (page)}
          <li><a class={['button',page === storage.page ? 'button-primary' : 'button-secondary']} href={'?page=' + page}
            aria-current={page === storage.page ? 'page' : undefined}
            aria-label={t(locale,'providerDashboard.numberedPage',{page:formatNumber(locale,page)})}>{formatNumber(locale,page)}</a></li>
        {/each}
        {#if storage.hasNext}
          <li><a class="button button-secondary pagination-arrow" href={'?page=' + (storage.page + 1)} rel="next"
            aria-label={t(locale,'projects.next')}><span aria-hidden="true">›</span></a></li>
        {/if}
      </ul>
    </nav>
  {/if}
{/if}

<p class="panel-note source"><a href={storage.source.allowanceUrl}>{t(locale,'neonStorage.source')}</a></p>

<style>
  .storage-grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit,minmax(min(100%,22rem),1fr)); }
  .organization { margin-block-end: 1rem; }
  article { min-inline-size: 0; }
  .usage-headline { display: flex; flex-wrap: wrap; gap: .5rem; align-items: baseline; margin-block-start: .8rem; }
  .usage-meter { display: block; inline-size: 100%; max-inline-size: 25rem; margin-block: .45rem .85rem; accent-color: var(--chart-1); }
  .quota-facts { overflow-wrap: anywhere; }
  .forecast-reading { display: grid; gap: .25rem; margin-block-start: .8rem; }
  .forecast-reading p, .forecast-reading span { margin: 0; }
  .branch-breakdown { margin-block-start: .9rem; font-size: .85rem; }
  .branch-breakdown summary { cursor: pointer; }
  .branch-breakdown table { margin-block-start: .5rem; inline-size: 100%; }
  .branch-breakdown th, .branch-breakdown td { padding: .3rem .2rem; text-align: start; overflow-wrap: anywhere; }
  .branch-breakdown tr > :last-child { text-align: end; white-space: nowrap; }
  .source { margin-block: .8rem; }
</style>
