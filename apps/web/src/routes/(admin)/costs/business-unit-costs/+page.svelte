<script lang="ts">
  import { formatCalendarDate,formatNumber,t } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import { findProvider } from '$lib/providers';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import type { PageProps } from './$types';

  let { data,form }: PageProps=$props();
  const locale=$derived(data.locale);
  const labels={articles:'businessCost.articles',users:'businessCost.users',requests:'metric.requests',items:'businessCost.items'} as const;
  const countPattern='0|[1-9][0-9]{0,29}';
  const section='business-unit-cost-report';

  function scope(projectLabel:string|null) {
    return projectLabel ?? t(locale,'metric.account');
  }
  function nativeMoney(amount:string|null,currency:string) {
    return amount===null ? t(locale,'common.unknown') : formatAlertValue(locale,amount,currency,'money');
  }
</script>

<svelte:head><title>{t(locale,'businessCost.title')}</title></svelte:head>

<header class="page-heading">
  <div>
    <h1>{t(locale,'businessCost.title')}</h1>
    <p>{t(locale,'businessCost.scope')}</p>
  </div>
  <a class="button button-secondary" href="/costs">{t(locale,'costs.title')}</a>
</header>

<section class="panel">
  {#if data.accounts.length}
    <form method="POST" action="?/create" class="filter-bar">
      <label class="field">
        <span>{t(locale,'common.connection')}</span>
        <select name="connectionId" required value={form?.input?.connectionId ?? ''}>
          <option value="">{t(locale,'businessCost.choose')}</option>
          {#each data.accounts as {id,label,providerId} (id)}
            <option value={id}>{findProvider(providerId)?.name ?? providerId} · {label} · {id.slice(0,8)}</option>
          {/each}
        </select>
      </label>
      <label class="field">
        <span>{t(locale,'businessCost.project')}</span>
        <select name="projectId" value={form?.input?.projectId ?? ''}>
          <option value="">{t(locale,'metric.account')}</option>
          {#each data.projects as {id,name} (id)}<option value={id}>{name}</option>{/each}
        </select>
      </label>
      <label class="field"><span>{t(locale,'common.from')} · <span>UTC</span></span>
        <input type="date" name="from" max={data.yesterday} value={form?.input?.from ?? data.yesterday} required />
      </label>
      <label class="field"><span>{t(locale,'common.to')} · <span>UTC</span></span>
        <input type="date" name="to" max={data.yesterday} value={form?.input?.to ?? data.yesterday} required />
      </label>
      <label class="field"><span>{t(locale,'whatIf.unit')}</span>
        <select name="unit" value={form?.input?.unit ?? 'articles'}>
          {#each data.units as unit (unit)}<option value={unit}>{t(locale,labels[unit])}</option>{/each}
        </select>
      </label>
      <label class="field"><span>{t(locale,'metric.count')}</span>
        <input name="quantity" inputmode="numeric" maxlength="30" pattern={countPattern} value={form?.input?.quantity ?? ''} required />
      </label>
      <button class="button button-primary" type="submit">{t(locale,'businessCost.save')}</button>
    </form>
  {:else}
    <p>{t(locale,'businessCost.noConnection')}</p>
  {/if}
  <FormFeedback {locale} feedback={form} />
</section>

{#if data.report}
  {@const report=data.report}
  {@const {count}=report}
  <section class="panel" id={section}>
    <h2>{count.connectionLabel} · {scope(count.projectLabel)}</h2>
    <p>{formatCalendarDate(locale,count.from)} – {formatCalendarDate(locale,count.to)} · <span>UTC</span></p>
    <div class="action-row">
      <form method="POST" action="?/update&countId={count.id}" class="filter-bar">
        <input type="hidden" name="id" value={count.id} />
        <input type="hidden" name="revision" value={count.revision} />
        <label class="field"><span>{t(locale,labels[count.unit])}</span>
          <input name="quantity" inputmode="numeric" maxlength="30" pattern={countPattern} value={count.quantity} required />
        </label>
        <button class="button button-secondary" type="submit">{t(locale,'common.save')}</button>
      </form>
      <form method="POST" action="?/remove&countId={count.id}">
        <input type="hidden" name="id" value={count.id} />
        <input type="hidden" name="revision" value={count.revision} />
        <button class="button button-secondary" type="submit">{t(locale,'businessCost.remove')}</button>
      </form>
    </div>
    {#if count.projectId}<p class="muted">{t(locale,'businessCost.allocated')}</p>{/if}
    {#if count.quantity==='0'}<p role="status">{t(locale,'businessCost.zero')}</p>{/if}
    {#if report.state!=='ready'}
      <p role="status">{t(locale,report.state==='too_many' ? 'costChanges.tooMany' : 'history.noData')}</p>
    {/if}
    {#each report.series as series (series.currency)}
      {@const label=t(locale,'businessCost.reported')+' · '+series.currency}
      <div class="cost-series" data-business-cost-currency={series.currency} data-unit-rate={series.perUnit}>
        <h3>{series.currency}</h3>
        <dl>
          <div><dt>{t(locale,'businessCost.reported')}</dt><dd>{nativeMoney(series.total,series.currency)}</dd></div>
          <div><dt>{t(locale,'businessCost.perUnit')}</dt><dd>{nativeMoney(series.perUnit,series.currency)}</dd></div>
        </dl>
        {#if series.missingCostDays}
          <p>{t(locale,'businessCost.costGaps',{count:formatNumber(locale,series.missingCostDays)})}</p>
        {/if}
        {#if series.missingAllocationDays}
          <p>{t(locale,'businessCost.allocationGaps',{count:formatNumber(locale,series.missingAllocationDays)})}</p>
        {/if}
        {#if series.belowPrecision}<p>{t(locale,'businessCost.precision')}</p>{/if}
        <MetricTimeSeries {locale} timeZone="UTC" {label} disclosureLabel={label} mode="bar" grain="daily"
          samples={series.readings.map(({date,amount})=>({at:date+'T00:00:00.000Z',calendarDate:true,value:amount}))}
          formatValue={(value)=>nativeMoney(value,series.currency)}
          formatAxisValue={(value)=>formatNumber(locale,value,{maximumSignificantDigits:3})} />
      </div>
    {/each}
    <p><a href={report.sourceRef}>{t(locale,'catalogPrice.source')}</a></p>
  </section>
{:else if data.hasSelection}
  <p class="panel" role="status">{t(locale,'businessCost.noRecord')}</p>
{/if}

<section class="panel">
  <h2>{t(locale,'businessCost.saved')}</h2>
  {#if data.rows.length}
    <ul class="count-list">
      {#each data.rows as row (row.id)}
        <li>
          <a href={'?page='+data.page+'&countId='+row.id+'#'+section} aria-current={data.report?.count.id===row.id ? 'page' : undefined}>
            {row.connectionLabel} · {scope(row.projectLabel)}
          </a>
          <span>{formatCalendarDate(locale,row.from)} – {formatCalendarDate(locale,row.to)} · {formatNumber(locale,row.quantity)} {t(locale,labels[row.unit])}</span>
        </li>
      {/each}
    </ul>
    {#if data.page>1 || data.hasNext}
      <nav class="action-row" aria-label={t(locale,'businessCost.saved')}>
        {#if data.page>1}<a class="button button-secondary" href={'?page='+(data.page-1)}>{t(locale,'projects.previous')}</a>{/if}
        {#if data.hasNext}<a class="button button-secondary" href={'?page='+(data.page+1)}>{t(locale,'projects.next')}</a>{/if}
      </nav>
    {/if}
  {:else}
    <p>{t(locale,'businessCost.empty')}</p>
  {/if}
</section>

<style>
  .count-list { padding-inline-start: 1.25rem; }
  .count-list li { margin-block: .5rem; }
  .count-list span { display: block; color: var(--text-muted); }
  .cost-series { border-block-start: 1px solid var(--border); margin-block-start: 1rem; }
  dl { display: flex; flex-wrap: wrap; gap: .5rem 1.25rem; }
  dd { margin: 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
</style>
