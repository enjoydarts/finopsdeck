<script lang="ts">
  import type { Snippet } from 'svelte';
  import { dashboardFilterHref, type DashboardFilterState } from '$lib/dashboard-filters';
  import { t, type Locale, type PlainMessageKey } from '$lib/i18n';
  import { providerName } from './measurements';

  let { state, locale, route, clearHref = route, hidden = {}, hint, allowProject = true, defaultDates, children }: {
    state: DashboardFilterState;
    locale: Locale;
    route: string;
    clearHref?: string;
    hidden?: Record<string,string>;
    hint?: PlainMessageKey;
    allowProject?: boolean;
    defaultDates?: {from:string;to:string};
    children?: Snippet;
  } = $props();

  const labels = {
    billing:'providerDashboard.billing', balance:'providers.capabilityBalance', usage:'usage.title',
    resources:'providerDashboard.resources', limits:'providers.capabilityQuota', other:'providerDashboard.otherMetrics',
    workers:'providerDashboard.workers', d1:'providerDashboard.d1', r2:'providerDashboard.r2', kv:'providerDashboard.kv',
    workersAi:'providerDashboard.workersAi', vectorize:'providerDashboard.vectorize', images:'providerDashboard.images',
    stream:'providerDashboard.stream', redis:'providerDashboard.redis', activity:'providerDashboard.activity',
    upstashVector:'providerDashboard.upstashVector', upstashSearch:'providerDashboard.upstashSearch', qstash:'providerDashboard.qstash'
  } as const;
  let filters = $derived(state.filters);
  let selected = $derived(state.accounts.find(account => account.id === (hidden.connection ?? filters.connection)));
  let providerId = $derived(state.providerId ?? selected?.providerId);
  let providerRoute = $derived(providerId ? '/dashboards/' + encodeURIComponent(providerId) : '/dashboards');
  let portfolioFilters = $derived({...filters, provider:providerId});
  let providerFilters = $derived({...filters, provider:undefined});
</script>

<section class="panel scope-panel" data-dashboard-filters aria-label={t(locale,'dashboardFilters.title')}>
  <form class="filter-bar" action={route} method="GET" aria-label={t(locale,'dashboardFilters.title')}>
    {#each Object.entries(hidden) as [key,value] (key)}
      <input type="hidden" name={key} {value} />
    {/each}
    {#if filters.provider && !hidden.provider}
      <input type="hidden" name="provider" value={filters.provider} />
    {/if}
    {#if filters.provider && state.providerId && !route.startsWith('/dashboards/')}
      <p class="field account-field"><span>{t(locale,'common.provider')}</span>{providerName(locale,state.providerId)}</p>
    {/if}
    <label class="field">
      <span>{t(locale,'common.from')}</span>
      <input type="date" name="from" value={filters.from ?? defaultDates?.from ?? ''} />
    </label>
    <label class="field">
      <span>{t(locale,'common.to')}</span>
      <input type="date" name="to" value={filters.to ?? defaultDates?.to ?? ''} />
    </label>
    {#if hidden.connection && selected}
      <p class="field account-field"><span>{t(locale,'common.connection')}</span>{selected.label} · {selected.id.slice(0,8)}</p>
    {:else if !hidden.connection}
      <label class="field account-field">
        <span>{t(locale,'common.connection')}</span>
        <select name="connection" value={filters.connection ?? ''}>
          <option value="">{t(locale,'common.all')}</option>
          {#each state.accounts as account (account.id)}
            <option value={account.id}>
              {state.providerId ? account.label : providerName(locale,account.providerId) + ' · ' + account.label} · {account.id.slice(0,8)}
            </option>
          {/each}
        </select>
      </label>
    {/if}
    <label class="field">
      <span>{t(locale,'dashboardFilters.category')}</span>
      <select name="section" value={filters.section ?? ''}>
        <option value="">{t(locale,'common.all')}</option>
        {#each state.sections as section (section.id)}
          <option value={section.id}>{t(locale,labels[section.label])}</option>
        {/each}
      </select>
    </label>
    {#if allowProject}
      <label class="field">
        <span>{t(locale,'metric.project')}</span>
        <select name="project" value={filters.project ?? ''}>
          <option value="">{t(locale,'common.all')}</option>
          {#each state.projects as project (project.id)}
            <option value={project.id}>{project.name}</option>
          {/each}
        </select>
      </label>
    {/if}
    <label class="field currency-field">
      <span>{t(locale,'dashboardFilters.currency')}</span>
      <input name="currency" type="text" maxlength="3" pattern={'[A-Za-z]{3}'}
        spellcheck="false" autocapitalize="characters" placeholder={t(locale,'common.all')}
        value={filters.currency ?? ''} />
    </label>
    {@render children?.()}
    <button class="button button-secondary" type="submit">{t(locale,'common.apply')}</button>
    {#if state.active}
      <a class="button button-secondary" href={clearHref}>{t(locale,'common.clear')}</a>
    {/if}
  </form>
  {#if state.invalid}
    <p class="panel-note" role="alert">{t(locale,'dashboardFilters.invalid')}</p>
  {:else if hint}
    <p class="panel-note">{t(locale,hint)}</p>
  {/if}
  {#if state.active && !state.invalid && providerId !== 'fixture'}
    <nav class="scope-links" aria-label={t(locale,'dashboardFilters.title')}>
      {#if route !== '/'}
        <a href={dashboardFilterHref('/',portfolioFilters)}>{t(locale,'nav.dashboard')}</a>
      {/if}
      {#if route !== '/costs'}
        <a href={dashboardFilterHref('/costs',portfolioFilters)}>{t(locale,'costs.title')}</a>
      {/if}
      {#if route !== providerRoute}
        <a href={dashboardFilterHref(providerRoute,providerFilters)}>
          {providerId ? providerName(locale,providerId) : t(locale,'nav.providerDashboards')}
        </a>
      {/if}
    </nav>
  {/if}
</section>

<style>
  .scope-panel {
    margin-block-end: 1rem;
  }

  .scope-panel :global(.field) {
    min-inline-size: 0;
    max-inline-size: 100%;
  }

  .account-field {
    inline-size: min(16rem,100%);
  }

  .currency-field {
    inline-size: min(10rem,100%);
  }

  .scope-links {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1rem;
    margin-block-start: 0.75rem;
  }
</style>
