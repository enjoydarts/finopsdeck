<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatMoney, t, type Locale } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import type { loadConnectionCostRecords } from '$lib/server/cost-records';

  let { locale, timeZone, providerId, rows }: {
    locale: Locale; timeZone: string; providerId: string; rows: Awaited<ReturnType<typeof loadConnectionCostRecords>>;
  } = $props();
  const amounts = [
    ['billedCost', 'providerDashboard.billed'], ['effectiveCost', 'providerDashboard.effective'],
    ['listCost', 'providerDashboard.list'], ['contractedCost', 'providerDashboard.contracted'],
    ['reportedCost', 'providerDashboard.reported'], ['estimatedCost', 'dashboard.estimated'], ['manualCost', 'metric.manual']
  ] as const;
</script>

{#if rows.length}
  <section class="panel observations">
    <header class="panel-heading"><h2>{t(locale, 'providerDashboard.amounts')}</h2></header>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-label={t(locale, 'providerDashboard.amounts')} tabindex="0">
      <table>
        <thead>
          <tr><th scope="col">{t(locale, 'metric.metric')}</th><th scope="col">{t(locale, 'metric.value')}</th>
            <th scope="col">{t(locale, 'common.period')}</th><th scope="col">{t(locale, 'metric.coverage')}</th></tr>
        </thead>
        <tbody>
          {#each rows as row}
            {@const start = row.chargePeriodStart ?? row.billingPeriodStart}
            {@const end = row.chargePeriodStart ? row.chargePeriodEnd : row.billingPeriodEnd}
            <tr>
              <th scope="row"><span class="table-title">{providerText(locale, providerId, row.metricId)}</span>
                {#if row.serviceName}<span class="table-secondary">{row.serviceName}</span>{/if}
              </th>
              <td><dl>{#each amounts as [field, label] (field)}
                {@const amount = row[field]}
                {#if amount !== null}<div><dt>{t(locale, label)}</dt><dd>{formatMoney(locale, row.billingCurrency, amount)}</dd></div>{/if}
              {/each}</dl></td>
              <td class="cell-period">
                {#if start}<span>{t(locale, 'common.from')}</span><time datetime={start}>{formatDateTime(locale, timeZone, start)}</time>{/if}
                {#if end}<span>{t(locale, 'common.to')}</span><time datetime={end}>{formatDateTime(locale, timeZone, end)}</time>{/if}
                {#if row.reportedDate}<time datetime={row.reportedDate}>{formatCalendarDate(locale,row.reportedDate)}</time>
                {:else if !start && !end}{t(locale, 'metric.periodUnknown')}{/if}
              </td>
              <td>{t(locale, row.scope === 'resource' ? 'metric.resource' : 'metric.account')}
                {#if row.resourceId}<span class="table-secondary">{row.resourceId}</span>{/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>
{/if}

<style>
  dt { font-size: .8rem; color: var(--muted); }
  dd { font-variant-numeric: tabular-nums; }
</style>
