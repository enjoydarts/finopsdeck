<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, t } from '$lib/i18n';
  import { dashboardFilterHref } from '$lib/dashboard-filters';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import DashboardScopeFilters from '$lib/ui/DashboardScopeFilters.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { billingCyclePeriod } from '$lib/ui/ProviderSpendSummary.svelte';
  import { collectionError, metricName, providerName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let {data}: PageProps = $props();
  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  const zone = 'UTC';
  let month = $derived(data.periodStart ? new Intl.DateTimeFormat(locale,{month:'long',year:'numeric',timeZone:zone}).format(new Date(data.periodStart)) : '');
  let groups = $derived(data.groups.toSorted((a,b) =>
    providerName(locale,a.providerId).localeCompare(providerName(locale,b.providerId),locale)));
</script>

<svelte:head>
  <title>{t(locale,'nav.providerDashboards')} · {t(locale,'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale,'nav.providerDashboards')}</h1>
    <p class="page-description">{t(locale,'providerDashboard.indexDescription')}</p>
  </div>
  <a class="button button-secondary" href="/providers">{t(locale,'connections.add')}</a>
</header>

<DashboardScopeFilters state={data.filterState} {locale} route="/dashboards" hint="dashboardFilters.listHint" />

{#if groups.length}
  <ul class="provider-grid">
    {#each groups as group (group.providerId)}
      <li class="panel provider-card" data-dashboard-provider={group.providerId}>
        <header class="provider-identity">
          <ProviderLogo providerId={group.providerId} />
          <h2>{providerName(locale,group.providerId)}</h2>
        </header>
        <div class="tag-group flex flex-wrap items-center gap-1.5">
          {#each group.statuses as status (status)}
            <ConnectionStatus {locale} providerId={group.providerId} {status} />
          {/each}
        </div>
        {#if group.billingCycles.length || group.totals.length || group.reported?.totals.length}
          <div class="provider-spend">
            {#if group.billingCycles.length}
              <div>
                <p>{t(locale,'providerDashboard.billingCycleSpend')}</p>
                <ul class="billing-cycle-list">
                  {#each group.billingCycles as cycle (JSON.stringify([cycle.connectionId,cycle.periodStart]))}
                    <li data-billing-cycle-start={cycle.periodStart}>
                      <p class="table-secondary">
                        {#if group.connections.length > 1}
                          {group.connections.find(connection => connection.id === cycle.connectionId)?.label ?? cycle.connectionId}
                          ·
                        {/if}
                        {@render billingCyclePeriod(locale,cycle.periodStart,cycle.periodEnd)}
                      </p>
                      <ul class="provider-amounts">
                        {#each cycle.totals as total (total.currency)}
                          <li><strong>{formatMoney(locale,total.currency,total.amount)}</strong> <small>{total.currency}</small></li>
                        {/each}
                        {#each cycle.unavailableCurrencies ?? [] as currency (currency)}
                          <li data-unavailable-billing-currency={currency}><strong>{t(locale,'common.unknown')}</strong> <small>{currency}</small></li>
                        {/each}
                      </ul>
                      {#if cycle.partial}
                        <p class="table-secondary">{t(locale,'providerDashboard.partialSpend')}</p>
                      {/if}
                    </li>
                  {/each}
                </ul>
                {#if group.providerId === 'cloudflare'}
                  <p class="table-secondary">{t(locale,'providerDashboard.cloudflareBillingScope')}</p>
                {/if}
              </div>
            {/if}
            {#if group.totals.length}
              <div class={{'calendar-spend':group.billingCycles.length > 0}}>
                <p class="table-secondary">{t(locale,'providerDashboard.monthSpend')} · {month} · {zone}</p>
                <ul class="provider-amounts">
                  {#each group.totals as total (total.currency)}
                    <li><strong>{formatMoney(locale,total.currency,total.amount)}</strong> <small>{total.currency}</small></li>
                  {/each}
                </ul>
              </div>
            {/if}
            {#if group.reported?.totals.length}
              <div>
                <p class="table-secondary">{t(locale,'providerDashboard.reported')} · {month}{#if !group.reported.providerDates} · {zone}{/if}</p>
                <ul class="provider-amounts">
                  {#each group.reported.totals as total (total.currency)}
                    <li><strong>{formatMoney(locale,total.currency,total.amount)}</strong> <small>{total.currency}</small></li>
                  {/each}
                </ul>
                {#if group.reported.partial}
                  <p class="table-secondary">{t(locale,'providerDashboard.partialSpend')}</p>
                {/if}
              </div>
            {/if}
          </div>
        {:else if group.recentCost}
          <div class="provider-spend">
            <p class="table-secondary">{metricName(locale,group.recentCost)}</p>
            <p class="provider-amounts"><strong>{formatMoney(locale,group.recentCost.currency,group.recentCost.value)}</strong>
              <small>{group.recentCost.currency}</small></p>
            {#if group.recentCost.periodStart}
              <p class="table-secondary">{@render billingCyclePeriod(locale,group.recentCost.periodStart,group.recentCost.periodEnd)}</p>
            {/if}
          </div>
        {/if}
        <div class="collection-summary">
          {#if group.readings}
            <p>{formatNumber(locale,group.readings)} · {t(locale,'dashboard.observations')}</p>
          {:else if !data.filterState.active}
            <p>{t(locale,'dashboard.emptyTitle')}</p>
          {/if}
          {#if group.latest}
            <p class="table-secondary">{t(locale,'connections.lastObservation')} ·
              <time datetime={group.latest}>{formatDateTime(locale,timeZone,group.latest)}</time></p>
          {/if}
          {#each group.errors as error (error)}
            <p class="table-secondary">{collectionError(locale,error)}</p>
          {/each}
        </div>
        <a class="button button-secondary button-compact"
          href={dashboardFilterHref('/dashboards/' + encodeURIComponent(group.providerId),{...data.filterState.filters,provider:undefined})}>
          {t(locale,'providerDashboard.open')}
        </a>
        <details class="connection-coverage">
        <summary>{t(locale,'providerDashboard.connectionCount',{count:formatNumber(locale,group.connections.length)})}</summary>
        <ul class="connection-records dashboard-connections">
          {#each group.connections as connection (connection.id)}
            <li>
              <div class="connection-heading">
                <a class="record-name" href={'/connections/' + encodeURIComponent(connection.id)}>
                  {connection.label}
                </a>
                <div class="tag-group flex flex-wrap items-center gap-1.5">
                  <ConnectionStatus {locale} providerId={group.providerId} status={connection.status} />
                </div>
              </div>
              <p class="table-secondary">
                {t(locale,'connections.reference')} · <code>{connection.id.slice(0,8)}</code> ·
                {#if connection.lastCollectedAt}
                  {t(locale,'connections.lastObservation')} · <time datetime={connection.lastCollectedAt}>{formatDateTime(locale,timeZone,connection.lastCollectedAt)}</time>
                {:else}
                  {t(locale,'connections.noneCollected')}
                {/if}
              </p>
            </li>
          {/each}
        </ul>
        </details>
      </li>
    {/each}
  </ul>
{:else if !data.filterState.invalid}
  <p class="panel panel-empty">{t(locale,'connections.empty')}</p>
{/if}

<style>
  .connection-heading { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: start; gap: .3rem .65rem; }
  .connection-heading a { overflow-wrap: anywhere; text-decoration: underline; text-underline-offset: .16em; }
  .dashboard-connections > li { padding-inline: 0; }
  .connection-coverage { font-size: .85rem; }
  .connection-coverage summary { cursor: pointer; color: var(--muted); }
  .collection-summary { font-size: .85rem; overflow-wrap: anywhere; }
  .provider-spend { display: grid; gap: .65rem; }
  .billing-cycle-list, .provider-amounts { list-style: none; padding: 0; margin: 0; }
  .billing-cycle-list { display: grid; gap: .45rem; margin-block: .25rem .4rem; }
  .provider-amounts strong { font-size: 1.45rem; font-variant-numeric: tabular-nums; }
  .calendar-spend { border-block-start: 1px solid var(--border); padding-block-start: .5rem; }
  .calendar-spend .provider-amounts strong { font-size: 1.1rem; }
  h2 { font-size: 1rem; }
</style>
