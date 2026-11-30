<script lang="ts">
  import { formatDateTime, formatMoney, t, type Locale } from '$lib/i18n';
  import {
    measurementCompleteness, measurementCoverage, measurementKey, measurementKind, measurementQuality,
    measurementSource, metricName, metricUnit, metricValue
  } from './measurements';
  import type { Measurement } from './measurements';

  let { locale, timeZone, rows, title, emptyText, detailed = false, history = false, linkConnections = true }: {
    locale: Locale;
    timeZone: string;
    rows: Measurement[];
    title: string;
    emptyText: string;
    detailed?: boolean;
    history?: boolean;
    linkConnections?: boolean;
  } = $props();

  const STALE_AGE_MS = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const formatRateDate = (date: string) => new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium', timeZone: 'UTC'
  }).format(new Date(date));
</script>

<section class="panel observations">
  <header class="panel-heading">
    <h2>{title}</h2>
  </header>
  {#if rows.length}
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
          {#each rows as row (measurementKey(row, history))}
            {@const unit = metricUnit(locale, row)}
            <tr>
              <th scope="row">
                <span class="table-title">{metricName(locale, row)}</span>
                {#if linkConnections}
                  <a class="table-secondary" href={'/connections/' + encodeURIComponent(row.connectionId)}>
                    {row.connectionLabel}
                  </a>
                {:else if detailed}
                  <span class="table-secondary">{measurementKind(locale, row.kind)}</span>
                  <span class="table-secondary">{row.resourceId}</span>
                {/if}
              </th>
              <td class="numeric-value">
                {metricValue(locale, row)}
                {#if unit}<small>{unit}</small>{/if}
                {#if row.displayConversion?.converted && row.displayConversion.rate}
                  <span class="table-secondary">
                    {t(locale, 'fx.converted', { value: formatMoney(locale, row.displayConversion.converted.currency, row.displayConversion.converted.amount) })}
                  </span>
                  <span class="table-secondary">
                    {#if row.displayConversion.reason === 'prior_rate'}{t(locale, 'fx.prior')} · {/if}
                    <time datetime={row.displayConversion.rate.date}>{formatRateDate(row.displayConversion.rate.date)}</time>
                    · {row.displayConversion.rate.source}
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
              <td>{measurementQuality(locale, row.quality)}</td>
              {#if detailed}
                <td>{measurementCoverage(locale, row.coverage)}</td>
                <td>{measurementCompleteness(locale, row.completeness)}</td>
                <td class="cell-period">
                  {#if row.reportedDate}
                    <time datetime={row.reportedDate}>{new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(row.reportedDate))}</time>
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
                    {t(locale, 'common.emptyValue')}
                  {/if}
                </td>
              {/if}
              <td>
                <time datetime={row.observedAt}>{formatDateTime(locale, timeZone, row.observedAt)}</time>
                {#if !history && now - Date.parse(row.observedAt) > STALE_AGE_MS}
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
  {:else}
    <p class="panel-empty">{emptyText}</p>
  {/if}
</section>
