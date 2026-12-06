<script lang="ts">
  import { formatCalendarDate, formatDateTime, t, type Locale } from '$lib/i18n';
  import type { MetricChartOptions } from './metric-chart';

  let { locale, timeZone, label, mode, grain, samples, formatValue, formatAxisValue, disclosureLabel, dateLabel }: MetricChartOptions & {
    locale: Locale;
    timeZone: string;
    disclosureLabel?: string;
    dateLabel?: string;
  } = $props();

  let open = $state(false);
  const sameDate = $derived(Map.groupBy(samples, sample => sample.at));

  function draw(canvas: HTMLCanvasElement) {
    const options = { locale, timeZone, label, mode, grain, samples, formatValue, formatAxisValue };
    let disposed = false;
    let stop: (() => void) | undefined;

    import('./metric-chart').then(({ renderMetricChart }) => {
      if (!disposed) stop = renderMetricChart(canvas, options);
    }).catch(() => {
      // A missing canvas context or chart chunk leaves the server-rendered table available.
      delete canvas.dataset.chartRendered;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }
</script>

{#snippet plot()}
  <div class="plot" role="img" aria-label={label}>
    <canvas {@attach draw} aria-hidden="true"></canvas>
  </div>
{/snippet}

{#if samples.length}
  <div class="metric-series">
    {#if !disclosureLabel}{@render plot()}{/if}
    <details bind:open>
      <summary>{disclosureLabel ?? t(locale, 'connections.collectionHistory')}</summary>
      {#if disclosureLabel && open}{@render plot()}{/if}
      <div class="readings">
        <table aria-label={label}>
          <thead>
            <tr>
              <th scope="col">{dateLabel ?? t(locale, 'dashboard.chartPeriod')}</th>
              <th scope="col">{t(locale, 'metric.value')}</th>
            </tr>
          </thead>
          <tbody>
            {#each samples as sample (JSON.stringify([sample.at, sample.periodStart, sample.periodEnd]))}
              <tr>
                <th scope="row">
                  {#if (sameDate.get(sample.at)?.length ?? 0) > 1 && sample.periodStart && sample.periodEnd}
                    <time datetime={sample.periodStart}>{formatDateTime(locale, timeZone, sample.periodStart)}</time>
                    –
                    <time datetime={sample.periodEnd}>{formatDateTime(locale, timeZone, sample.periodEnd)}</time>
                  {:else}
                    <time datetime={sample.calendarDate ? sample.at.slice(0, 10) : sample.at}>
                      {sample.calendarDate ? formatCalendarDate(locale, sample.at) : formatDateTime(locale, timeZone, sample.at)}
                    </time>
                  {/if}
                </th>
                <td>{sample.value === null ? t(locale, 'history.noData') : formatValue(sample.value)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </details>
  </div>
{/if}

<style>
  .metric-series { min-inline-size: 0; margin-block-start: .65rem; }
  .plot { position: relative; block-size: 9rem; }
  .plot:not(:has([data-chart-rendered])) { display: none; }
  canvas { color: var(--chart-1); border-color: var(--border); background-color: var(--surface); }
  .plot { color: var(--text-muted); }
  details { font-size: .8rem; }
  summary { cursor: pointer; padding-block: .35rem; }
  .readings { max-block-size: 15rem; overflow: auto; }
  table { border-collapse: collapse; inline-size: 100%; font-size: inherit; }
  td, th { padding: .35rem .25rem; text-align: start; border-block-end: 1px solid var(--border); white-space: normal; }
  tbody th { min-inline-size: 0; font-weight: normal; }
  td, thead th:last-child { text-align: end; font-variant-numeric: tabular-nums; }
</style>
