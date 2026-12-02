<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import type { DashboardProjectCostReport } from '$lib/server/dashboard-project-costs';
  import { measurementCoverage, measurementKey, metricName, providerName } from './measurements';

  let { report, locale, timeZone }: {report:DashboardProjectCostReport;locale:Locale;timeZone:string} = $props();

  function money(currency: string, value: string) {
    const digits = value.split('.')[1]?.length ?? 0;
    return digits > 100 ? currency + ' ' + value : formatNumber(locale,value,{
      style:'currency',currency,currencyDisplay:'code',maximumFractionDigits:Math.max(3,digits)
    });
  }
</script>

{#snippet instant(value: string)}
  <time datetime={value} title={value}>{formatDateTime(locale,timeZone,value)}</time>
{/snippet}

{#snippet columns()}
  <thead><tr>
    <th scope="col">{t(locale,'common.connection')}</th>
    <th scope="col">{t(locale,'common.period')}</th>
    <th scope="col">{t(locale,'projects.attributedAt')}</th>
    <th scope="col">{t(locale,'projects.originalCost')}</th>
    <th scope="col">{t(locale,'projects.share')}</th>
  </tr></thead>
{/snippet}

{#snippet allocation(projectName: string, weightBps: number, currency: string, original: string, share: string)}
  <td class="numeric-value">{money(currency,original)}</td>
  <td>
    <span class="numeric-value">{money(currency,share)}</span>
    <span class="table-secondary">{projectName} · {formatNumber(locale,weightBps / 10000,{style:'percent',maximumFractionDigits:2})}</span>
  </td>
{/snippet}

<section class="panel" aria-labelledby="dashboard-project-costs">
  <header class="panel-heading">
    <div>
      <h2 id="dashboard-project-costs">{t(locale,'projects.attributedCosts')}</h2>
      <p>{formatCalendarDate(locale,report.from)} – {formatCalendarDate(locale,report.to)}</p>
      <p>{t(locale,'dashboard.projectCostScope')}</p>
    </div>
  </header>
  {#if report.invalidRange}
    <p class="panel-empty" role="alert">{t(locale,'projects.invalidRange')}</p>
  {:else}
    {#each report.warnings as warning (warning.provider)}
      <p class="panel-empty">{t(locale,warning.reason === 'too_many' ? 'dashboard.projectCostLimit' : 'dashboard.projectAccountScope',
        {provider:providerName(locale,warning.provider)})}</p>
    {/each}
    {#if report.daily.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for the cost table.) -->
      <div class="table-scroll" role="region" aria-label={t(locale,'dashboard.projectDailyCosts')} tabindex="0">
        <table>
          <caption>{t(locale,'dashboard.projectDailyCosts')}</caption>
          {@render columns()}
          <tbody>
            {#each report.daily as row (JSON.stringify([row.connectionId,row.chargeStart,row.currency]))}
              <tr>
                <th scope="row">
                  <a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a>
                  <span class="table-secondary">{metricName(locale,{providerId:row.providerId,metricId:row.providerId + '.daily_cost'})}</span>
                </th>
                <td><time datetime={row.chargeStart.slice(0,10)}>{formatCalendarDate(locale,row.chargeStart)} UTC</time></td>
                <td>{@render instant(new Date(Date.parse(row.chargeEnd) - 1).toISOString())}</td>
                {@render allocation(row.projectName,row.weightBps,row.currency,row.original,row.amount)}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
    {#if report.snapshots.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for the cost table.) -->
      <div class="table-scroll" role="region" aria-label={t(locale,'dashboard.projectCostSnapshots')} tabindex="0">
        <table>
          <caption>{t(locale,'dashboard.projectCostSnapshots')}</caption>
          {@render columns()}
          <tbody>
            {#each report.snapshots as row (measurementKey(row.point))}
              <tr>
                <th scope="row">
                  <a href={'/connections/' + encodeURIComponent(row.point.connectionId)}>{row.point.connectionLabel}</a>
                  <span class="table-secondary">{metricName(locale,row.point)} ·
                    {row.point.resourceName || row.point.resourceId || measurementCoverage(locale,row.point.coverage)}</span>
                </th>
                <td class="cell-period">
                  {#if row.point.periodStart}{t(locale,'common.from')} {@render instant(row.point.periodStart)}{/if}
                  {#if row.point.periodEnd}{t(locale,'common.to')} {@render instant(row.point.periodEnd)}{/if}
                  {#if !row.point.periodStart && !row.point.periodEnd}{t(locale,'metric.periodUnknown')}{/if}
                </td>
                <td>{@render instant(row.point.cutoff)}</td>
                {@render allocation(row.projectName,row.weightBps,row.currency,row.point.value,row.amount)}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
    {#if !report.daily.length && !report.snapshots.length && !report.warnings.length}
      <p class="panel-empty">{t(locale,'costs.empty')}</p>
    {/if}
    {#if report.previous || report.next}
      <nav class="filter-bar" aria-label={t(locale,'projects.attributedCosts')}>
        {#if report.previous}<a class="button button-secondary" href={report.previous}>{t(locale,'projects.previous')}</a>{/if}
        {#if report.next}<a class="button button-secondary" href={report.next}>{t(locale,'projects.next')}</a>{/if}
      </nav>
    {/if}
  {/if}
</section>
