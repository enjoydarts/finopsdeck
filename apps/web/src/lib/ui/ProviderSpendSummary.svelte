<script module lang="ts">
  import { formatCalendarDate, t, type Locale } from '$lib/i18n';

  export { billingCyclePeriod };
</script>

<script lang="ts">
  import { formatDateTime, formatMoney } from '$lib/i18n';
  import { metricName } from './measurements';
  import type { loadProviderSpend } from '$lib/server/provider-spend';

  let { locale, timeZone, providerId, spend, connections, resourceNames }: {
    locale:Locale; timeZone:string; providerId:string; spend:Awaited<ReturnType<typeof loadProviderSpend>>;
    connections:readonly {id:string;label:string}[];
    resourceNames:Record<string,string>;
  } = $props();
  const billingZone = 'UTC';
  let hasCycles = $derived(spend.billingCycles.length > 0);
  let monthlyTotals = $derived(spend.totals.length ? spend.totals : spend.reportedTotals);
  let monthlyHeading = $derived(t(locale,spend.reportedTotals.length || providerId === 'upstash'
    ? 'providerDashboard.reported' : 'providerDashboard.monthSpend'));
  let reportedDetails = $derived((providerId === 'oci' && spend.reported.some(row => row.coverage === 'account')
    ? spend.reported.filter(row => row.coverage === 'account') : spend.reported).slice(0,50));
  let month = $derived(new Intl.DateTimeFormat(locale,{timeZone:billingZone,month:'long',year:'numeric'})
    .format(new Date(spend.periodStart)));
</script>

{#snippet billingCyclePeriod(locale: Locale, periodStart: string, periodEnd: string | null)}
  {#if periodEnd}
    {t(locale,'providerDashboard.billingCycleRange',{
      start:formatCalendarDate(locale,periodStart),end:formatCalendarDate(locale,periodEnd)
    })}
  {:else}
    {t(locale,'providerDashboard.billingCycleStart',{start:formatCalendarDate(locale,periodStart)})}
  {/if}
{/snippet}

<section class="panel spend-summary" id="provider-spend-summary" aria-labelledby="provider-spend-heading">
  {#if hasCycles}
    <h2 id="provider-spend-heading">{t(locale,'providerDashboard.billingCycleSpend')}</h2>
    {#each spend.billingCycles as cycle (JSON.stringify([cycle.connectionId,cycle.periodStart]))}
      <div class="billing-cycle" data-billing-cycle-start={cycle.periodStart}>
        <div class="spend-head">
          <p class="table-secondary">
            {#if connections.length > 1}
              {connections.find(connection => connection.id === cycle.connectionId)?.label ?? cycle.connectionId}
              ·
            {/if}
            {@render billingCyclePeriod(locale,cycle.periodStart,cycle.periodEnd)}
          </p>
          <p class="table-secondary">
            {t(locale,'dashboard.latest')} · <time datetime={cycle.latest}>{formatDateTime(locale,timeZone,cycle.latest)}</time>
          </p>
        </div>
        <ul class="spend-totals">
          {#each cycle.totals as total (total.currency)}
            <li><span class="table-secondary">{total.currency}</span><strong>{formatMoney(locale,total.currency,total.amount)}</strong></li>
          {/each}
          {#each cycle.unavailableCurrencies ?? [] as currency (currency)}
            <li data-unavailable-billing-currency={currency}><span class="table-secondary">{currency}</span><strong>{t(locale,'common.unknown')}</strong></li>
          {/each}
        </ul>
        {#if cycle.partial}
          <p class="table-secondary">{t(locale,'providerDashboard.partialSpend')}</p>
        {/if}
        {#if cycle.products.length}
          <details>
            <summary>{t(locale,'providerDashboard.billingProducts')}</summary>
            <ul class="reported-costs">
              {#each cycle.products as product (JSON.stringify([product.metricId,product.currency]))}
                <li>
                  <span>{metricName(locale,{providerId,metricId:product.metricId})}</span>
                  <span><strong>{formatMoney(locale,product.currency,product.amount)}</strong> <small>{product.currency}</small></span>
                </li>
              {/each}
            </ul>
          </details>
        {/if}
      </div>
    {/each}
  {/if}
  {#if !hasCycles || monthlyTotals.length}
    <div class={{'calendar-spend':hasCycles}}>
      <div class="spend-head">
        <div>
          {#if hasCycles}
            <h3>{monthlyHeading}</h3>
          {:else}
            <h2 id="provider-spend-heading">{monthlyHeading}</h2>
          {/if}
          <p class="table-secondary">{month}{#if !spend.providerDates} · {billingZone}{/if}</p>
        </div>
        {#if spend.latest}
          <p class="table-secondary">
            {t(locale,'dashboard.latest')} · <time datetime={spend.latest}>{formatDateTime(locale,timeZone,spend.latest)}</time>
          </p>
        {/if}
      </div>
      {#if monthlyTotals.length}
        <ul class="spend-totals">
          {#each monthlyTotals as total (total.currency)}
            <li><span class="table-secondary">{total.currency}</span><strong>{formatMoney(locale,total.currency,total.amount)}</strong></li>
          {/each}
        </ul>
      {:else if !spend.reported.length}
        <p class="panel-note">{t(locale,'dashboard.noBilledCosts')}</p>
      {/if}
      {#if spend.partial}
        <p class="table-secondary">{t(locale,'providerDashboard.partialSpend')}</p>
      {/if}
    </div>
  {/if}
  {#if providerId === 'cloudflare' && (hasCycles || spend.totals.length || spend.reported.length)}
    <p class="table-secondary billing-note">{t(locale,'providerDashboard.cloudflareBillingScope')}</p>
  {/if}
  {#if reportedDetails.length}
    <details open={!monthlyTotals.length}>
      <summary>{t(locale,'providerDashboard.reported')}</summary>
      <ul class="reported-costs">
        {#each reportedDetails as row (JSON.stringify([row.connectionId,row.resourceId,row.metricId,row.currency,row.observedAt,row.periodStart]))}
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
  h2, h3 { margin: 0; }
  h3 { font-size: 1rem; }
  .spend-head p { margin-block: .3rem 0; }
  .spend-totals { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: .8rem 1.75rem; margin-block: .65rem; }
  .spend-totals li { display: grid; gap: .2rem; }
  .spend-totals strong { font-size: clamp(1.55rem,3vw,2.25rem); font-variant-numeric: tabular-nums; }
  .billing-cycle + .billing-cycle, .calendar-spend { margin-block-start: .9rem; padding-block-start: .85rem; border-block-start: 1px solid var(--border); }
  .billing-note { margin-block-start: .7rem; }
  .calendar-spend .spend-totals strong { font-size: 1.25rem; }
  details { margin-block-start: .7rem; }
  summary { cursor: pointer; }
  .reported-costs { list-style: none; padding: 0; }
  .reported-costs li { display: flex; justify-content: space-between; flex-wrap: wrap; gap: .45rem .9rem;
    padding-block: .55rem; border-block-end: 1px solid var(--border); overflow-wrap: anywhere; }
</style>
