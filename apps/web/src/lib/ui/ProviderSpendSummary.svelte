<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatMoney, t, type Locale } from '$lib/i18n';
  import { metricName } from './measurements';
  import type { loadProviderSpend } from '$lib/server/provider-spend';

  let { locale, timeZone, providerId, spend, resourceNames }: {
    locale:Locale; timeZone:string; providerId:string; spend:Awaited<ReturnType<typeof loadProviderSpend>>;
    resourceNames:Record<string,string>;
  } = $props();
  const billingZone = 'UTC';
  let month = $derived(new Intl.DateTimeFormat(locale,{timeZone:billingZone,month:'long',year:'numeric'})
    .format(new Date(spend.periodStart)));
</script>

<section class="panel spend-summary" id="provider-spend-summary" aria-labelledby="provider-spend-heading">
  <div class="spend-head">
    <div>
      <h2 id="provider-spend-heading">{t(locale,'providerDashboard.monthSpend')}</h2>
      <p class="table-secondary">{month} · {billingZone}</p>
    </div>
    {#if spend.latest}
      <p class="table-secondary">{t(locale,'dashboard.latest')} · <time datetime={spend.latest}>{formatDateTime(locale,timeZone,spend.latest)}</time></p>
    {/if}
  </div>
  {#if spend.totals.length}
    <ul class="spend-totals">
      {#each spend.totals as total (total.currency)}
        <li><span class="table-secondary">{total.currency}</span><strong>{formatMoney(locale,total.currency,total.amount)}</strong></li>
      {/each}
    </ul>
  {:else if !spend.reported.length}
    <p class="panel-note">{t(locale,'dashboard.noBilledCosts')}</p>
  {/if}
  {#if spend.partial}
    <p class="table-secondary">{t(locale,'providerDashboard.partialSpend')}</p>
  {/if}
  {#if spend.reported.length}
    <details open={!spend.totals.length}>
      <summary>{t(locale,'providerDashboard.reported')}</summary>
      <ul class="reported-costs">
        {#each spend.reported as row (JSON.stringify([row.connectionId,row.resourceId,row.metricId,row.currency,row.observedAt,row.periodStart]))}
          <li>
            <div>
              <strong>{metricName(locale,{providerId,metricId:row.metricId})}</strong>
              <span class="table-secondary">{row.coverage === 'account' ? t(locale,'metric.account') :
                resourceNames[JSON.stringify([row.connectionId,row.resourceId])] ?? row.resourceId}</span>
            </div>
            <div>
              <strong>{formatMoney(locale,row.currency,row.amount)}</strong> <small>{row.currency}</small>
              <span class="table-secondary">
                {#if row.reportedDate}
                  <time datetime={row.reportedDate}>{formatCalendarDate(locale,row.reportedDate)}</time>
                {:else if row.periodStart || row.periodEnd}
                  {#if row.periodStart}<time datetime={row.periodStart}>{formatDateTime(locale,timeZone,row.periodStart)}</time>{/if}
                  {#if row.periodStart && row.periodEnd} – {/if}
                  {#if row.periodEnd}<time datetime={row.periodEnd}>{formatDateTime(locale,timeZone,row.periodEnd)}</time>{/if}
                {:else}
                  {t(locale,'metric.periodUnknown')} · <time datetime={row.observedAt}>{formatDateTime(locale,timeZone,row.observedAt)}</time>
                {/if}
              </span>
            </div>
          </li>
        {/each}
      </ul>
    </details>
  {/if}
</section>

<style>
  .spend-summary { padding: 1.1rem 1.25rem; border-block-start: 3px solid var(--primary); }
  .spend-head { display: flex; justify-content: space-between; align-items: start; flex-wrap: wrap; gap: .25rem 1rem; }
  .spend-head h2 { margin: 0; }
  .spend-head p { margin-block: .3rem 0; }
  .spend-totals { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: .8rem 1.75rem; margin-block: .65rem; }
  .spend-totals li { display: grid; gap: .2rem; }
  .spend-totals strong { font-size: clamp(1.55rem,3vw,2.25rem); font-variant-numeric: tabular-nums; }
  details { margin-block-start: .7rem; }
  summary { cursor: pointer; }
  .reported-costs { list-style: none; padding: 0; }
  .reported-costs li { display: flex; justify-content: space-between; flex-wrap: wrap; gap: .45rem .9rem;
    padding-block: .55rem; border-block-end: 1px solid var(--border); overflow-wrap: anywhere; }
</style>
