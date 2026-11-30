<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { measurementKey, measurementSource, metricName, metricValue, type Measurement } from './measurements';

  let { locale, timeZone, rows, kind = 'cost' }: {
    locale: Locale;
    timeZone: string;
    rows: Measurement[];
    kind?: 'cost' | 'balance';
  } = $props();

  let groups = $derived.by(() => {
    const recent = rows.filter((row) => row.kind === kind && row.currency
      && (row.source === 'fixture' ? row.quality !== 'unavailable' : row.source === 'api' && row.quality === 'actual')
      && row.value.trim() && Number.isFinite(Number(row.value)));
    recent.sort((left, right) => Date.parse(right.reportedDate ?? right.periodStart ?? right.observedAt)
      - Date.parse(left.reportedDate ?? left.periodStart ?? left.observedAt));

    const grouped = Object.groupBy(recent, (row) => row.source + ':' + row.currency);
    return Object.entries(grouped).flatMap(([key, group]) => {
      if (!group) return [];
      const first = group[0];
      if (!first?.currency) return [];

      const records = group.slice(0, 6);
      return [{
        key,
        currency: first.currency,
        source: first.source,
        records
      }];
    });
  });
  let count = $derived(groups.reduce((total, group) => total + group.records.length, 0));
</script>

<section class="panel chart-panel" aria-labelledby="cost-chart-title">
  <header class="panel-heading">
    <div>
      <h2 id="cost-chart-title">{t(locale, kind === 'cost' ? 'dashboard.chart' : 'dashboard.balanceChart')}</h2>
      <p>{t(locale, kind === 'cost' ? 'dashboard.chartDescription' : 'dashboard.balanceChartDescription')}</p>
    </div>
    <small>{timeZone}</small>
  </header>
  {#if groups.length}
    <div class="chart">
      <p class="chart-count">{t(locale, 'dashboard.chartShowing', { count: formatNumber(locale, count) })}</p>
      {#each groups as group (group.key)}
        <figure class="chart-group">
          <figcaption>
            <span>{group.currency}</span>
            <span class={['tag', group.source === 'fixture' ? 'tag-synthetic' : 'tag-neutral']}>
              {measurementSource(locale, group.source)}
            </span>
          </figcaption>
          <table class="chart-rows" aria-label={group.currency + ' · ' + measurementSource(locale, group.source)}>
            <colgroup>
              <col class="chart-label-column" />
              <col class="chart-value-column" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">{t(locale, 'metric.metric')}</th>
                <th scope="col">{t(locale, 'metric.value')}</th>
              </tr>
            </thead>
            <tbody>
              {#each group.records as row (measurementKey(row, true))}
                <tr class="chart-row">
                  <th scope="row" class="chart-label">
                    <span>{row.connectionLabel} · {row.resourceName || row.resourceId}</span>
                    <small>{metricName(locale, row)} ·
                      {#if row.reportedDate}
                        <time datetime={row.reportedDate}>{formatCalendarDate(locale, row.reportedDate)}</time>
                      {:else}
                        {@const time = row.periodStart ?? row.observedAt}
                        <time datetime={time}>{formatDateTime(locale, timeZone, time)}</time>
                      {/if}
                    </small>
                  </th>
                  <td class="numeric-value">{metricValue(locale, row)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </figure>
      {/each}
    </div>
  {:else}
    <div class="chart-placeholder">
      <p>{t(locale, 'dashboard.chartEmpty')}</p>
    </div>
  {/if}
</section>
