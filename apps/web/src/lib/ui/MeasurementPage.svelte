<script lang="ts">
  import { page } from '$app/state';
  import type { Snippet } from 'svelte';
  import { formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import ObservationChart from './ObservationChart.svelte';
  import Observations from './Observations.svelte';
  import { isUpstashCommandUpperBound } from '../../../../../packages/providers/upstash/limits.ts';
  import { exactReading, measurementKey, measurementReading, metricName, type Measurement } from './measurements';

  let { section, locale, timeZone, rows, invalidRange, currentPage, hasNext, total, pageSize, sort, limits = false,
    filters, showMeasurements = true, children }: {
    section: 'usage' | 'costs';
    locale: Locale;
    timeZone: string;
    rows: Measurement[];
    invalidRange: boolean;
    currentPage: number;
    hasNext: boolean;
    total: number; pageSize: number; sort: string; limits?: boolean;
    children?: Snippet; filters?: Snippet; showMeasurements?: boolean;
  } = $props();

  const dates = /^(\d{4})-(\d{2})-(\d{2})$/;
  const isoDate = (value: string | null) => value && dates.test(value) ? value : '';
  let from = $derived(isoDate(page.url.searchParams.get('from')));
  let to = $derived(isoDate(page.url.searchParams.get('to')));
  let filtered = $derived(Boolean(from || to));
  let isCost = $derived(section === 'costs');
  let route = $derived('/' + section);
  let title = $derived(t(locale, isCost ? 'costs.title' : 'usage.title'));
  let description = $derived(t(locale, isCost ? 'costs.description' : 'usage.description'));
  function pageLink(index: number) {
    const parameters = new URLSearchParams(page.url.search);
    parameters.set('page',String(index));
    return route + '?' + parameters.toString();
  }

</script>

<svelte:head>
  <title>{title} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{title}</h1>
    <p class="page-description">{description}</p>
  </div>
  <details class="disclosure export-menu">
    <summary>{t(locale, 'common.exportAll')}</summary>
    <div class="disclosure-body">
      <a href="/api/v1/exports?format=csv" download>{t(locale, 'common.csv')}</a>
      <a href="/api/v1/exports?format=json" download>{t(locale, 'common.json')}</a>
    </div>
  </details>
</header>

{#if filters}
  {@render filters()}
{:else}
<form class="panel filter-bar" action={route} method="GET" aria-label={t(locale, 'common.filters')}>
  <label class="field">
    <span>{t(locale, 'common.from')}</span>
    <input type="date" name="from" value={from} />
  </label>
  <label class="field">
    <span>{t(locale, 'common.to')}</span>
    <input type="date" name="to" value={to} />
  </label>
  {#if !isCost}
    <label class="field">
      <span>{t(locale, 'metric.kind')}</span>
      <select name="view" value={limits ? 'limits' : 'usage'}>
        <option value="usage">{t(locale, 'usage.observations')}</option>
        <option value="limits">{t(locale, 'usage.reportedLimits')}</option>
      </select>
    </label>
  {/if}
  <label class="field">
    <span>{t(locale, 'metric.observed')}</span>
    <select name="sort" value={sort}>
      <option value="newest">{t(locale, 'usage.newest')}</option>
      <option value="oldest">{t(locale, 'usage.oldest')}</option>
    </select>
  </label>
  <button class="button button-secondary" type="submit">{t(locale, 'common.apply')}</button>
  {#if filtered}
    <a class="button button-secondary" href={route}>{t(locale, 'common.clear')}</a>
  {/if}
</form>
{/if}

{#if invalidRange && !filters}
  <p class="panel-note" role="alert">{t(locale, 'error.invalidForm')}</p>
{/if}

{@render children?.()}

{#if isCost && showMeasurements}
  <ObservationChart {locale} {timeZone} {rows} />
{/if}

{#if limits}
  <section class="panel">
    <header class="panel-heading"><h2>{t(locale, 'usage.reportedLimits')}</h2></header>
    {#if rows.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-label={t(locale, 'usage.reportedLimits')} tabindex="0">
        <table>
          <thead><tr>
            <th scope="col">{t(locale, 'metric.metric')}</th>
            <th scope="col">{t(locale, 'metric.resource')}</th>
            <th scope="col">{t(locale, 'metric.limit')}</th>
            <th scope="col">{t(locale, 'metric.observed')}</th>
          </tr></thead>
          <tbody>
            {#each rows as row (measurementKey(row, filtered))}
              <tr>
                <th scope="row">{metricName(locale, row)}<a class="table-secondary" href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a></th>
                <td>{row.resourceName || row.resourceId}</td>
                <td class="numeric-value" title={exactReading(locale, row)}>
                  {#if row.providerId === 'upstash' && isUpstashCommandUpperBound(row.metricId, row.value)}
                    {t(locale, 'usage.apiBound')}
                    <span class="table-secondary">{measurementReading(locale, row)}</span>
                  {:else}
                    {measurementReading(locale, row)}
                  {/if}
                </td>
                <td>{formatDateTime(locale, timeZone, row.observedAt)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="panel-note">{t(locale, 'providerDashboard.noSeries')}</p>
    {/if}
  </section>
{:else if showMeasurements}
  <Observations {locale} {timeZone} {rows}
    title={t(locale, isCost ? 'costs.observations' : 'usage.observations')}
    emptyText={t(locale, isCost ? 'costs.empty' : 'usage.empty')} detailed history={filtered} />
{/if}

{#if !invalidRange && showMeasurements}
  <nav class="filter-bar" aria-label={title}>
    <span>{t(locale, 'usage.pageRange', {
      first: formatNumber(locale, total ? (currentPage - 1) * pageSize + 1 : 0),
      last: formatNumber(locale, Math.min(total, currentPage * pageSize)), total: formatNumber(locale, total),
      page: formatNumber(locale, currentPage), pages: formatNumber(locale, Math.max(1, Math.ceil(total / pageSize)))
    })}</span>
    {#if currentPage > 1}
      <a class="button button-secondary" href={pageLink(currentPage - 1)}>{t(locale, 'projects.previous')}</a>
    {:else}
      <button class="button button-secondary" disabled>{t(locale, 'projects.previous')}</button>
    {/if}
    {#if hasNext}
      <a class="button button-secondary" href={pageLink(currentPage + 1)}>{t(locale, 'projects.next')}</a>
    {:else}
      <button class="button button-secondary" disabled>{t(locale, 'projects.next')}</button>
    {/if}
  </nav>
{/if}
