<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatMoney, formatNumber, t, type Locale } from '$lib/i18n';
  import {
    measurementCompleteness, measurementCoverage, measurementKey, measurementKind, measurementQuality,
    measurementSource, metricName, measurementReading, exactReading
  } from './measurements';
  import { isStaleObservation, isStaleReferenceRate } from './observation-freshness';
  import type { Measurement } from './measurements';

  let { locale, timeZone, rows, title, emptyText, detailed = false, history = false, linkConnections = true, heading = true }: {
    locale: Locale;
    timeZone: string;
    rows: Measurement[];
    title: string;
    emptyText: string;
    heading?: boolean;
    detailed?: boolean;
    history?: boolean;
    linkConnections?: boolean;
  } = $props();

  const now = Date.now();
  let groups = $derived.by(() => {
    const byResource = new Map<string, Measurement[]>();
    for (const row of rows) {
      const key = JSON.stringify([row.connectionId, row.resourceId]);
      const group = byResource.get(key);
      if (group) group.push(row);
      else byResource.set(key, [row]);
    }
    return Array.from(byResource, ([key, readings]) => ({
      key,
      readings,
      representative: readings.find((row) => row.kind === 'cost' || row.kind === 'balance') ?? readings[0]!,
      stale: !history && readings.some((row) => isStaleObservation(row.observedAt, now)),
    }));
  });
</script>

{#snippet table(readings: Measurement[])}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-label={title} tabindex="0">
    <table aria-label={title}>
      <thead>
        <tr>
          <th scope="col">{t(locale, 'metric.metric')}</th>
          <th scope="col">{t(locale, 'metric.value')}</th>
          <th scope="col">{t(locale, 'metric.source')}</th>
          <th scope="col">{t(locale, 'metric.quality')}</th>
          {#if detailed}
            <th scope="col">{t(locale, 'metric.coverage')}</th>
            <th scope="col">{t(locale, 'metric.completeness')}</th>
            <th scope="col">{t(locale, 'common.period')}</th>
          {/if}
          <th scope="col">{t(locale, 'metric.observed')}</th>
        </tr>
      </thead>
      <tbody>
        {#each readings as row (measurementKey(row, history))}
          <tr>
            <th scope="row">
              <span class="table-title">{metricName(locale, row)}</span>
              {#if linkConnections}
                <a class="table-secondary" href={'/connections/' + encodeURIComponent(row.connectionId)}>
                  {row.connectionLabel}
                </a>
              {:else if detailed}
                <span class="table-secondary">{measurementKind(locale, row.kind)}</span>
              {/if}
              <span class="table-secondary" title={row.resourceId}>{row.resourceName || (row.resourceId === 'account' ? t(locale,'metric.account') : row.resourceId)}</span>
            </th>
            <td class="numeric-value">
              <span title={exactReading(locale, row)}>{measurementReading(locale, row)}</span>
              {#if row.displayConversion?.converted && row.displayConversion.rate}
                {@const rate = row.displayConversion.rate}
                <span class="table-secondary">
                  {t(locale, 'fx.converted', { value: formatMoney(locale, row.displayConversion.converted.currency, row.displayConversion.converted.amount) })}
                </span>
                <span class="table-secondary">
                  {t(locale, 'fx.rate')} · 1 {rate.base} = {formatNumber(locale, rate.rate, { maximumFractionDigits: 100 })} {rate.quote}
                  · <time datetime={rate.date}>{formatCalendarDate(locale, rate.date)}</time> · {rate.source}
                  {#if isStaleReferenceRate(rate.date, row.displayConversion.asOfDate)}
                    <span class="tag tag-warning">{t(locale, 'fx.staleRate')}</span>
                  {/if}
                </span>
              {:else if row.displayConversion?.reason === 'missing_rate'}
                <span class="table-secondary">{t(locale, 'fx.missing', { currency: row.displayConversion.target })}</span>
              {/if}
            </td>
            <td>
              <span class={['tag', row.source === 'fixture' ? 'tag-synthetic' : 'tag-neutral']}>
                {measurementSource(locale, row.source)}
              </span>
            </td>
            <td>
              {#if row.kind === 'limit'}{t(locale, 'metric.limit')}{/if}
              {#if row.kind !== 'limit' || row.quality !== 'actual'}
                {measurementQuality(locale, row.quality)}
              {/if}
            </td>
            {#if detailed}
              <td>{measurementCoverage(locale, row.coverage)}</td>
              <td>{measurementCompleteness(locale, row.completeness)}</td>
              <td class="cell-period">
                {#if row.reportedDate}
                  <time datetime={row.reportedDate}>{formatCalendarDate(locale, row.reportedDate)}</time>
                {/if}
                {#if row.periodStart}
                  <span>{t(locale, 'common.from')}</span>
                  <time datetime={row.periodStart}>{formatDateTime(locale, timeZone, row.periodStart)}</time>
                {/if}
                {#if row.periodEnd}
                  <span>{t(locale, 'common.to')}</span>
                  <time datetime={row.periodEnd}>{formatDateTime(locale, timeZone, row.periodEnd)}</time>
                {/if}
                {#if row.resetAt}
                  <span>{t(locale, 'metric.resetAt')}</span>
                  <time datetime={row.resetAt}>{formatDateTime(locale, timeZone, row.resetAt)}</time>
                {/if}
                {#if !row.periodStart && !row.periodEnd && !row.resetAt && !row.reportedDate}
                  {t(locale, 'common.unknown')}
                {/if}
              </td>
            {/if}
            <td>
              <time datetime={row.observedAt}>{formatDateTime(locale, timeZone, row.observedAt)}</time>
              {#if !history && isStaleObservation(row.observedAt, now)}
                <span class="tag tag-warning freshness" title={t(locale, 'dashboard.staleDescription')}>
                  {t(locale, 'dashboard.stale')}
                </span>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/snippet}

<section class="panel observations" aria-label={title}>
  {#if heading}
    <header class="panel-heading"><h2>{title}</h2><small>{timeZone}</small></header>
  {/if}
  {#if !rows.length}
    <p class="panel-empty">{emptyText}</p>
  {:else if groups.length > 1 || rows.length > 6}
    {#each groups as group (group.key)}
      {@const row = group.representative}
      <details class="observation-group">
        <summary>
          <strong>{row.connectionLabel} · {row.resourceName || (row.resourceId === 'account' ? t(locale,'metric.account') : row.resourceId)}</strong>
          <span class="group-info">{t(locale, 'dashboard.chartShowing', {count: formatNumber(locale, group.readings.length)})}
            · {metricName(locale, row)} <span title={exactReading(locale, row)}>{measurementReading(locale, row)}</span></span>
          {#if group.stale}
            <span class="tag tag-warning" title={t(locale, 'dashboard.staleDescription')}>{t(locale, 'dashboard.stale')}</span>
          {/if}
        </summary>
        {@render table(group.readings)}
      </details>
    {/each}
  {:else}
    {@render table(rows)}
  {/if}
</section>

<style>
  .observation-group { border-block-start: 1px solid var(--border); }
  summary { cursor: pointer; padding: .75rem 1.15rem; overflow-wrap: anywhere; }
  .group-info { margin-inline: .5rem; color: var(--text-muted); font-size: .85rem; }
</style>
