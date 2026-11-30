<script lang="ts">
  import { formatCalendarDate, formatDateTime, t, type Locale } from '$lib/i18n';
  import { isStaleObservation } from './observation-freshness';
  import type { MetricDefinition } from '../../../../../packages/plugin-sdk/src/metric-definitions.ts';
  import { measurementKey, measurementQuality, metricName, exactReading, measurementReading, type Measurement } from './measurements';

  let { locale, timeZone, rows, history, definitions }: {
    locale: Locale; timeZone: string; rows: Measurement[]; history: Measurement[];
    definitions: (Pick<MetricDefinition, 'key' | 'display' | 'serviceKey'> & { history: boolean })[];
  } = $props();

  const now = Date.now();
  const serviceNames = new Map(Object.entries({ workers_ai: 'Workers AI', workers: 'Workers', d1: 'D1', r2: 'R2',
    kv: 'Workers KV', vectorize: 'Vectorize', images: 'Cloudflare Images', stream: 'Cloudflare Stream', redis: 'Redis' }));

  function timeline(row: Measurement) {
    const sequence = history.filter((point) => point.connectionId === row.connectionId && point.metricId === row.metricId
      && point.resourceId === row.resourceId && point.currency === row.currency && point.unit === row.unit
      && point.coverage === row.coverage && point.source === row.source && point.quality === row.quality
      && point.value.trim() && Number.isFinite(Number(point.value)) && Number(point.value) >= 0);
    const samples = new Map<string, Measurement>();
    for (const point of sequence) {
      const at = point.reportedDate ?? point.periodEnd ?? point.observedAt;
      if (!samples.has(at)) samples.set(at, point);
    }
    const recent = [...samples].sort(([left], [right]) => left.localeCompare(right)).slice(-6);
    return recent;
  }

  let cards = $derived.by(() => {
    const byMetric = new Map(definitions.map((entry) => [entry.key, entry]));
    const shown = new Set<string>();
    return rows.flatMap((row) => {
      if (shown.size >= 6 || shown.has(row.metricId)) return [];
      shown.add(row.metricId);
      const definition = byMetric.get(row.metricId);
      return [{ row, service: definition ? serviceNames.get(definition.serviceKey) : undefined, display: definition?.display ?? 'generic',
        samples: definition?.history && definition.display !== 'status' ? timeline(row) : [] }];
    });
  });
</script>

{#if cards.length}
  <section class="metrics" aria-label={t(locale, 'dashboard.metrics')}>
    {#each cards as {row, service, display, samples} (measurementKey(row))}
      <article class="panel headline">
        {#if service}<span class="headline-caption">{service}</span>{/if}
        <h2>{metricName(locale, row)}</h2>
        <p class="headline-value" title={exactReading(locale, row)}>
          {#if display === 'status'}
            <span class="tag tag-neutral">{row.value}</span>
          {:else if display === 'generic' && !Number.isFinite(Number(row.value))}
            {row.value}
          {:else}
            {measurementReading(locale, row)}
          {/if}
        </p>
        {#if display === 'quota' && row.unit === 'percent' && row.quality !== 'unavailable' && Number.isFinite(Number(row.value))}
          <progress max="100" value={Math.max(0, Math.min(100, Number(row.value)))} aria-label={metricName(locale, row)}></progress>
        {/if}
        <p class="headline-caption">{row.resourceName || row.resourceId} · {measurementQuality(locale, row.quality)}</p>
        <time class="headline-caption" datetime={row.observedAt}>{formatDateTime(locale, timeZone, row.observedAt)}</time>
        {#if isStaleObservation(row.observedAt, now)}
          <span class="tag tag-warning" title={t(locale, 'dashboard.staleDescription')}>{t(locale, 'dashboard.stale')}</span>
        {/if}
        {#if samples.length > 1}
          <details>
            <summary>{t(locale, 'connections.collectionHistory')}</summary>
            <ul>
              {#each samples as [at, point] (at)}
                <li>
                  <time datetime={at}>{point.reportedDate ? formatCalendarDate(locale, at) : formatDateTime(locale, timeZone, at)}</time>
                  <strong title={exactReading(locale, point)}>{measurementReading(locale, point)}</strong>
                </li>
              {/each}
            </ul>
          </details>
        {/if}
      </article>
    {/each}
  </section>
{/if}

<style>
  .metrics { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%, 16rem),1fr)); gap: .8rem; }
  .headline-value { white-space: nowrap; overflow-x: auto; }
  .headline-caption { margin-block-start: 0; overflow-wrap: anywhere; }
  details { margin-block-start: .5rem; font-size: .8rem; }
  summary { cursor: pointer; }
  ul { padding: 0; list-style: none; }
  li { display: grid; grid-template-columns: 1fr auto; gap: .2rem; margin-block: .5rem; }
</style>
