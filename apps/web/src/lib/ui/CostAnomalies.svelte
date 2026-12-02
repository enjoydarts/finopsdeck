<script lang="ts">
  import { formatCalendarDate, formatNumber, t, type Locale } from '$lib/i18n';
  import { formatAlertValue, formatAnomalyThresholds } from '$lib/alert-values';
  import type { loadCurrentCostAnomalies } from '$lib/server/cost-anomalies';

  let { locale, report }: {
    locale: Locale;
    report: Awaited<ReturnType<typeof loadCurrentCostAnomalies>>;
  } = $props();

  const reasonKeys = {
    within_thresholds: 'anomaly.normal',
    missing_candidate: 'anomaly.missing',
    excluded_adjustment: 'anomaly.adjustment',
    insufficient_baseline: 'anomaly.insufficient',
    zero_baseline: 'anomaly.newSpend',
    thresholds_exceeded: 'anomaly.spike',
    consecutive_increases: 'anomaly.sustained'
  } as const;

  function lastBaselineDay(end: string) {
    return new Date(Date.parse(end) - 86_400_000).toISOString().slice(0,10);
  }
</script>

<section class="panel" aria-labelledby="cost-anomaly-title">
  <header class="panel-heading">
    <h2 id="cost-anomaly-title">{t(locale,'anomaly.title')}</h2>
    <time datetime={report.date}>{formatCalendarDate(locale,report.date)} · <span>UTC</span></time>
  </header>
  {#if report.state === 'no_connection'}
    <p class="panel-empty">{t(locale,'anomaly.noConnection')}</p>
  {:else if report.state === 'ambiguous_scope'}
    <p class="panel-empty">{t(locale,'anomaly.ambiguous')}</p>
  {:else if report.state === 'assessed'}
    {@const result = report.assessment}
    {@const last = lastBaselineDay(result.baseline.end)}
    {@const evidenceLink = '/dashboards/anthropic?' + new URLSearchParams({
      connection: report.connectionId, from: result.baseline.start, to: report.date
    })}
    <p class="panel-note">{t(locale,'anomaly.description')}</p>
    <div class="assessment">
      <a href={evidenceLink}>{report.connectionLabel} · {t(locale,'anomaly.evidence')}</a>
      <span class="tag" class:tag-warning={result.evidence.length > 0} class:tag-neutral={result.evidence.length === 0}>
        {t(locale,reasonKeys[result.reason])}
      </span>
    </div>
    <p class="panel-note">{t(locale,'anomaly.baseline',{
      from: formatCalendarDate(locale,result.baseline.start),
      to: formatCalendarDate(locale,last),
      count: formatNumber(locale,result.baseline.usableDays)
    })}</p>
    <p class="panel-note">{formatAnomalyThresholds(locale,result.currency,result.thresholds.minimumAbsoluteIncrease,
      result.thresholds.minimumRelativeIncreaseBps)}</p>
    {#if result.expected !== null && result.observed !== null && result.delta !== null}
      <dl class="amounts">
        <div><dt>{t(locale,'anomaly.expected')}</dt><dd>{formatAlertValue(locale,result.expected,result.currency,'money')}</dd></div>
        <div><dt>{t(locale,'anomaly.observed')}</dt><dd>{formatAlertValue(locale,result.observed,result.currency,'money')}</dd></div>
        <div><dt>{t(locale,'metric.delta')}</dt><dd>{formatAlertValue(locale,result.delta,result.currency,'money')}</dd></div>
      </dl>
    {/if}
    {#if result.evidence.length > 1}
      <ul class="evidence" aria-label={t(locale,'anomaly.evidence')}>
        {#each result.evidence as reading (reading.date)}
          <li><time datetime={reading.date}>{formatCalendarDate(locale,reading.date)}</time> ·
            {formatAlertValue(locale,reading.amount,result.currency,'money')}</li>
        {/each}
      </ul>
    {/if}
  {/if}
</section>

<style>
  .assessment,.amounts,.evidence { display: flex; flex-wrap: wrap; align-items: baseline; gap: .65rem 1.25rem; }
  .amounts,.evidence { margin-block: .75rem 0; }
  .amounts dt,.evidence { color: var(--text-muted); }
  .amounts dd { margin: 0; font-variant-numeric: tabular-nums; }
  .evidence { list-style: none; padding: 0; }
</style>
