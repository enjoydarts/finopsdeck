<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t } from '$lib/i18n';
  import { formatAnomalyThresholds } from '$lib/alert-values';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const { locale,settings } = $derived(data);
  const reasons = {
    within_thresholds: 'anomaly.normal', missing_candidate: 'anomaly.missing', excluded_adjustment: 'anomaly.adjustment',
    insufficient_baseline: 'anomaly.insufficient', zero_baseline: 'anomaly.newSpend', thresholds_exceeded: 'anomaly.spike',
    consecutive_increases: 'anomaly.sustained'
  } as const;
  function amount(value: string | null, currency: string) {
    return value === null ? t(locale,'common.unknown') : formatNumber(locale,value,{
      style:'currency',currency,currencyDisplay:'code',maximumFractionDigits:100
    });
  }
  function evidenceLink(id: string, from: string, to: string, currency: string) {
    return '/dashboards/openai?' + new URLSearchParams({connection:id,from,to,currency});
  }
</script>

<svelte:head><title>{t(locale,'openaiReview.title')}</title></svelte:head>

<header class="page-heading">
  <div>
    <h1 id="openai-cost-anomaly-title">{t(locale,'openaiReview.title')}</h1>
    <p>{t(locale,'openaiReview.scope')}</p>
  </div>
  <a class="button button-secondary" href="/costs">{t(locale,'costs.title')}</a>
</header>

{#if data.choices.length}
  <section class="panel">
    <form method="GET" class="filter-bar" aria-label={t(locale,'openaiReview.title')}>
      <label class="field">
        <span>{t(locale,'common.connection')}</span>
        <select name="connectionId" value={data.connectionId ?? ''} required>
          <option value="">{t(locale,'openaiReview.select')}</option>
          {#each data.choices as {id,label} (id)}
            <option value={id}>{label} · {id.slice(0,8)}</option>
          {/each}
        </select>
      </label>
      <label class="field">
        <span>{t(locale,'anomaly.cloudflareDate')}</span>
        <input name="date" type="date" value={data.date ?? data.latestDate} max={data.latestDate} required />
      </label>
      <button class="button button-primary" type="submit">{t(locale,'common.apply')}</button>
    </form>
    {#if !data.connectionId}
      <p role="status">{t(locale,'openaiReview.select')}</p>
    {:else if !data.date}
      <p role="status">{t(locale,'openaiReview.early')}</p>
    {/if}
  </section>
{:else}
  <p class="panel" role="status">{t(locale,'openaiReview.noConnection')}</p>
{/if}

{#if data.report}
  {@const report = data.report}
  {#if report.state === 'assessed' && report.connection}
    {@const id = report.connection.id}
    {#each report.series as {assessment,observedAt,receiptState,readings} (assessment.currency)}
      {@const currency = assessment.currency}
      {@const label = t(locale,'openaiReview.readings') + ' · ' + currency}
      {@const baselineEnd = new Date(Date.parse(assessment.baseline.end)-86_400_000).toISOString().slice(0,10)}
      <section class="panel" data-openai-review-currency={currency} data-kind={assessment.kind} data-receipt={receiptState}>
        <div class="panel-heading">
          <h2>{report.connection.label} · {currency}</h2>
          <span class={['tag',{'tag-warning':assessment.evidence.length>0}]}>{t(locale,receiptState==='early'
            ? 'openaiReview.early' : receiptState==='unavailable' ? 'openaiReview.unavailable' : reasons[assessment.reason])}</span>
        </div>
        <p>{t(locale,'anomaly.baseline',{from:formatCalendarDate(locale,assessment.baseline.start),
          to:formatCalendarDate(locale,baselineEnd),count:formatNumber(locale,assessment.baseline.usableDays)})}</p>
        <p>{formatAnomalyThresholds(locale,currency,assessment.thresholds.minimumAbsoluteIncrease,
          assessment.thresholds.minimumRelativeIncreaseBps)}</p>
        {#if observedAt}
          <p class="muted">{t(locale,'metric.observed')} <time datetime={observedAt}>{formatDateTime(locale,settings.timeZone,observedAt)}</time></p>
        {/if}
        <dl class="amounts">
          <div><dt>{t(locale,'anomaly.expected')}</dt><dd>{amount(assessment.expected,currency)}</dd></div>
          <div><dt>{t(locale,'anomaly.observed')}</dt><dd data-amount={assessment.observed}>{amount(assessment.observed,currency)}</dd></div>
          <div><dt>{t(locale,'metric.delta')}</dt><dd data-delta={assessment.delta}>{amount(assessment.delta,currency)}</dd></div>
        </dl>
        <MetricTimeSeries {locale} timeZone="UTC" {label} mode="bar" grain="daily" dateLabel={t(locale,'anomaly.cloudflareDate')}
          samples={readings.map(({date,amount})=>({at:date+'T00:00:00.000Z',calendarDate:true,value:amount}))}
          formatValue={(value)=>amount(value,currency)}
          formatAxisValue={(value)=>formatNumber(locale,value,{style:'currency',currency,currencyDisplay:'code',maximumSignificantDigits:3})} />
        <p><a href={evidenceLink(id,assessment.baseline.start,report.date,currency)}>{t(locale,'anomaly.evidence')}</a></p>
      </section>
    {/each}
  {:else}
    <p class="panel" role="status">{t(locale,report.state==='too_many' ? 'openaiReview.limit' : 'openaiReview.unavailable')}</p>
  {/if}
  <p><a href={report.sourceRef}>{t(locale,'openaiReview.source')}</a></p>
{/if}

<style>
  .amounts { display: flex; flex-wrap: wrap; gap: .65rem 1.25rem; }
  .amounts dd { margin: 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
</style>
