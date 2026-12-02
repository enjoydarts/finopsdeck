<script lang="ts">
  import { formatCalendarDate, formatNumber, t, type Locale } from '$lib/i18n';
  import { formatAlertValue, formatAnomalyThresholds } from '$lib/alert-values';
  import type { loadOciCostAnomalies } from '$lib/server/oci-cost-anomalies';

  type Report = Awaited<ReturnType<typeof loadOciCostAnomalies>>;
  type Assessment = Report['series'][number]['assessment'];
  type Dimension = Report['series'][number]['details']['services'];
  let {locale,report,choices,selected}: {
    locale:Locale; report:Report; choices:readonly {id:string;label:string}[]; selected?:string;
  } = $props();

  const reasonKeys = {
    within_thresholds:'anomaly.normal',
    missing_candidate:'anomaly.missing',
    excluded_adjustment:'anomaly.adjustment',
    insufficient_baseline:'anomaly.insufficient',
    zero_baseline:'anomaly.newSpend',
    thresholds_exceeded:'anomaly.spike',
    consecutive_increases:'anomaly.sustained'
  } as const;
  const detailKinds = [
    ['services','costChanges.services'],['resources','costChanges.resources']
  ] as const;

  function baseline(result: Assessment) {
    const lastDay = new Date(Date.parse(result.baseline.end) - 86_400_000).toISOString().slice(0,10);
    return t(locale,'anomaly.baseline',{
      from:formatCalendarDate(locale,result.baseline.start),to:formatCalendarDate(locale,lastDay),
      count:formatNumber(locale,result.baseline.usableDays)
    });
  }

  function source(result: Assessment, resource?: string) {
    const query = new URLSearchParams({
      connection:report.connection!.id,from:result.baseline.start,to:result.date
    });
    if (resource && resource.length <= 512) query.set('resource',resource);
    return '/dashboards/oci?' + query;
  }

  function amount(value: string | null, currency: string) {
    return value === null ? t(locale,'common.unknown') : formatAlertValue(locale,value,currency,'money');
  }
</script>

{#snippet evidence(result: Assessment)}
  {#if result.evidence.length > 1}
    <ul class="evidence" aria-label={t(locale,'anomaly.evidence')}>
      {#each result.evidence as reading (reading.date)}
        <li>
          <time datetime={reading.date}>{formatCalendarDate(locale,reading.date)}</time> ·
          {amount(reading.amount,result.currency)}
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

{#snippet dimension(group: Dimension, key: (typeof detailKinds)[number][1], currency: string)}
  {@const heading = 'oci-anomaly-' + currency + '-' + key}
  <section aria-labelledby={heading} class="dimension">
    <h4 id={heading}>{t(locale,key)}</h4>
    <p>{t(locale,'anomaly.ociDetailCoverage',{
      count:formatNumber(locale,group.comparable),total:formatNumber(locale,group.present)
    })}</p>
    {#if group.findings.length}
      {#if group.findings.length < group.anomalous}
        <p>{t(locale,'anomaly.ociMoreFindings',{
          shown:formatNumber(locale,group.findings.length),total:formatNumber(locale,group.anomalous)
        })}</p>
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
        <table aria-labelledby={heading}>
          <thead>
            <tr>
              <th scope="col">{t(locale,key === 'costChanges.services' ? 'costChanges.service' : 'metric.resource')}</th>
              <th scope="col">{t(locale,'common.status')}</th>
              <th scope="col">{t(locale,'anomaly.expected')}</th>
              <th scope="col">{t(locale,'anomaly.observed')}</th>
              <th scope="col">{t(locale,'anomaly.ociReportedIncrease')}</th>
            </tr>
          </thead>
          <tbody>
            {#each group.findings as item (item.id)}
              <tr>
                <th scope="row"><a href={source(item.assessment,item.id)}>{item.label}</a></th>
                <td>
                  {t(locale,reasonKeys[item.assessment.reason])}<span class="table-secondary">{baseline(item.assessment)}</span>
                  {@render evidence(item.assessment)}
                </td>
                <td class="numeric-value">{amount(item.assessment.expected,currency)}</td>
                <td class="numeric-value">{amount(item.assessment.observed,currency)}</td>
                <td class="numeric-value">{amount(item.assessment.delta,currency)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p>{t(locale,group.comparable ? 'anomaly.ociNoFindings' : 'anomaly.ociNoDetails')}</p>
    {/if}
  </section>
{/snippet}

<section class="panel" aria-labelledby="oci-cost-anomaly-title">
  <header class="panel-heading">
    <div>
      <h2 id="oci-cost-anomaly-title">{t(locale,'anomaly.ociTitle')}</h2>
      <p>{t(locale,'anomaly.ociDescription')}</p>
    </div>
    <time datetime={report.date}>{formatCalendarDate(locale,report.date)} · <span>UTC</span></time>
  </header>
  {#if choices.length > 1}
    <form method="GET" action="/costs#oci-cost-anomaly-title" class="scope-picker">
      <label class="field">
        <span>{t(locale,'common.connection')}</span>
        <select name="ociConnection" value={selected ?? ''} required>
          <option value="" disabled>{t(locale,'common.connection')}</option>
          {#each choices as connection (connection.id)}<option value={connection.id}>{connection.label}</option>{/each}
        </select>
      </label>
      <button class="button button-secondary" type="submit">{t(locale,'common.apply')}</button>
    </form>
  {/if}
  {#if report.state === 'ambiguous_scope'}
    <p class="panel-empty">{t(locale,choices.length > 1 && !selected ? 'anomaly.ociAmbiguous' : 'anomaly.ociChangedScope')}</p>
  {:else if report.state === 'too_many'}
    <p class="panel-empty">{t(locale,'anomaly.ociAccountLimit')}</p>
  {:else if report.state !== 'assessed'}
    <p class="panel-empty">{t(locale,'anomaly.ociUnavailable')}</p>
  {:else if report.connection}
    {#each report.series as {assessment,details} (assessment.currency)}
      {@const currency = assessment.currency}
      {@const id = 'oci-anomaly-' + currency}
      <section class="currency" aria-labelledby={id}>
        <h3 id={id}>{currency}</h3>
        <div class="summary">
          <a href={source(assessment)}>{report.connection.label} · {t(locale,'anomaly.evidence')}</a>
          <span class={['tag',assessment.evidence.length ? 'tag-warning' : 'tag-neutral']}>
            {t(locale,reasonKeys[assessment.reason])}
          </span>
        </div>
        <p>{baseline(assessment)}</p>
        <p>{formatAnomalyThresholds(locale,currency,assessment.thresholds.minimumAbsoluteIncrease,
          assessment.thresholds.minimumRelativeIncreaseBps)}</p>
        <dl class="totals">
          <div><dt>{t(locale,'anomaly.expected')}</dt><dd>{amount(assessment.expected,currency)}</dd></div>
          <div><dt>{t(locale,'anomaly.observed')}</dt><dd>{amount(assessment.observed,currency)}</dd></div>
          <div><dt>{t(locale,'metric.delta')}</dt><dd>{amount(assessment.delta,currency)}</dd></div>
        </dl>
        {@render evidence(assessment)}
        {#if details.state === 'ready'}
          <p>{t(locale,'anomaly.ociEvidenceHelp')}</p>
          {#each detailKinds as [kind,key] (kind)}
            {@render dimension(details[kind],key,currency)}
          {/each}
        {:else}
          <p>{t(locale,details.state === 'too_many' ? 'anomaly.ociDetailLimit' : 'anomaly.ociNoDetails')}</p>
        {/if}
      </section>
    {/each}
  {/if}
</section>

<style>
  .scope-picker,.summary,.totals { display:flex; flex-wrap:wrap; align-items:baseline; gap:.5rem 1rem; }
  .scope-picker { padding: .8rem 1rem; align-items:end; }
  .scope-picker label { max-inline-size:100%; }
  .currency,.dimension { padding:.75rem 1rem; border-block-start:1px solid var(--border); }
  .currency p,.dimension p { margin-block:.4rem; color:var(--text-muted); }
  .totals dt { color:var(--text-muted); }
  .totals dd { margin:0; font-variant-numeric:tabular-nums; }
  .evidence { display:flex; flex-wrap:wrap; gap:.35rem .75rem; list-style:none; padding:0; color:var(--text-muted); }
  .table-scroll { margin-inline:-1rem; }
</style>
