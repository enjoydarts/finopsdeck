<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, formatQuantity, t } from '$lib/i18n';
  import { findProvider, providerText } from '$lib/providers';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import Observations from '$lib/ui/Observations.svelte';
  import ProviderCosts from '$lib/ui/ProviderCosts.svelte';
  import ProviderMetricCards from '$lib/ui/ProviderMetricCards.svelte';
  import ProviderQuotaCards from '$lib/ui/ProviderQuotaCards.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { collectionError, lookup, providerName, verificationLevelKeys } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let connection = $derived(data.connection);
  let provider = $derived(findProvider(connection.providerId));
  const tabs = { overview: 'nav.dashboard', usage: 'usage.title', billing: 'providerDashboard.billing', resources: 'providerDashboard.resources' } as const;
  const capabilityNames = { billing: 'providerDashboard.billing', balance: 'providers.capabilityBalance', usage: 'usage.title',
    quotas: 'providers.capabilityQuota', resources: 'providerDashboard.resources', historicalUsage: 'history.title' } as const;
  const capabilityStates = { unsupported: 'providerDashboard.unsupported', permission_required: 'providerDashboard.permission',
    plan_required: 'providerDashboard.plan', unknown: 'common.unknown', supported: 'history.available' } as const;
  function resourceHref(connectionId: string, resourceId: string) {
    return '/connections/' + encodeURIComponent(connectionId) + '/resource?' +
      new URLSearchParams({ resource: resourceId });
  }
  const sourceStatusKeys = { available: 'history.available', no_data: 'history.noData', unavailable: 'history.unavailable' } as const;
  const statuses = { pending: 'history.pending', completed: 'history.completed', failed: 'history.failed', canceled: 'history.canceled' } as const;
</script>

<svelte:head>
  <title>{connection.label} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header connection-page-heading">
  <div>
    <a class="back-link" href="/connections">{t(locale, 'nav.connections')}</a>
    <div class="provider-identity">
      <ProviderLogo providerId={connection.providerId} size="large" />
      <div>
        <h1>{connection.label}</h1>
        <p class="page-description">{providerName(locale, connection.providerId)}</p>
      </div>
    </div>
  </div>
  <div class="tag-group flex flex-wrap items-start gap-1.5">
    <ConnectionStatus {locale} providerId={connection.providerId} status={connection.status} />
    {#if connection.providerId === 'openai' && connection.status !== 'paused'}
      <a class="button button-secondary button-compact" href={'/connections/' + encodeURIComponent(connection.id) + '/openai-costs'}>
        {t(locale, 'openaiCost.title')}
      </a>
    {:else if connection.providerId === 'neon'}
      <a class="button button-secondary button-compact" href={'/connections/' + encodeURIComponent(connection.id) + '/neon-compute'}>
        {t(locale, 'neonCompute.title')}
      </a>
      <a class="button button-secondary button-compact" href={'/connections/' + encodeURIComponent(connection.id) + '/neon-free-compute'}>
        {t(locale, 'neonFree.title')}
      </a>
    {/if}
    {#if data.githubRepositoryCostAvailable}
      <a class="button button-secondary button-compact" href={'/connections/' + encodeURIComponent(connection.id) + '/github-repositories'}>
        {t(locale, 'githubRepositoryCost.title')}
      </a>
    {/if}
    {#if data.awsCostExplorerAvailable}
      <a class="button button-secondary button-compact" href={'/connections/' + encodeURIComponent(connection.id) + '/aws-cost-explorer'}>
        {t(locale, 'awsCostExplorer.title')}
      </a>
    {/if}
    {#if data.cloudflareBillingAvailable}
      <a class="button button-secondary button-compact" href={'/connections/' + encodeURIComponent(connection.id) + '/cloudflare-billing'}>
        {t(locale, 'cloudflareBilling.title')}
      </a>
    {/if}
    <a class="button button-secondary button-compact"
      href={'/dashboards/' + encodeURIComponent(connection.providerId) + '?' + new URLSearchParams({connection:connection.id})}>
      {t(locale,'providerDashboard.open')}
    </a>
  </div>
</header>

<nav class="provider-nav" aria-label={connection.label}>
  {#each Object.entries(tabs) as [key, label] (key)}
    {#if key === 'overview' || lookup(data.views, key)}
      <a href={'?view=' + key} aria-current={data.view === key ? 'page' : undefined}>{t(locale, label)}</a>
    {/if}
  {/each}
</nav>

<FormFeedback {locale} feedback={form} />

{#if data.view === 'overview'}
<section class="panel panel-detail" aria-labelledby="collection-state-title">
  <header class="panel-heading">
    <h2 id="collection-state-title">{t(locale, 'dashboard.dataSources')}</h2>
  </header>
  <dl class="data-facts">
    <div>
      <dt>{t(locale, 'connections.type')}</dt>
      <dd>{t(locale, provider?.synthetic ? 'connections.synthetic' : 'dashboard.providerData')}</dd>
    </div>
    {#if connection.providerId === 'github'}
      <div>
        <dt>{t(locale, 'connections.githubBillingScope')}</dt>
        <dd>{t(locale, data.githubLogin ? 'connections.githubPersonalScope' : 'connections.githubOrganizationScope')}</dd>
      </div>
      {#if data.githubLogin}
        <div>
          <dt>{providerText(locale, 'github', 'username')}</dt>
          <dd>{data.githubLogin}</dd>
        </div>
      {/if}
    {/if}
    <div>
      <dt>{t(locale, 'connections.lastObservation')}</dt>
      <dd>
        {#if connection.lastCollectedAt}
          <time datetime={connection.lastCollectedAt}>{formatDateTime(locale, timeZone, connection.lastCollectedAt)}</time>
        {:else}
          {t(locale, 'connections.noneCollected')}
        {/if}
      </dd>
    </div>
    {#if connection.lastError}
      <div>
        <dt>{t(locale, 'connections.lastError')}</dt>
        <dd>
          {collectionError(locale, connection.lastError)}
          {#if data.retryAt}
            <p>{t(locale, 'connections.retryScheduled', { when: formatDateTime(locale, timeZone, data.retryAt) })}</p>
          {/if}
        </dd>
      </div>
    {/if}
  </dl>
  {#if data.githubLogin}
    <details class="disclosure" open={Boolean(form?.error) || connection.lastError === 'unauthorized'}>
      <summary>{t(locale, 'connections.githubPersonalReplaceKey')}</summary>
      <div class="disclosure-body">
        <p>{t(locale, 'connections.githubPersonalAccess')}</p>
        <p><a href="https://github.com/settings/personal-access-tokens/new?name=FinOpsDeck%20personal%20billing&plan=read"
            target="_blank" rel="noreferrer">{t(locale, 'connectionGuide.reference')}</a></p>
        <form method="POST" action="?/replaceGitHubPersonal" class="stack-form">
          <label class="field">
            <span>{providerText(locale, 'github', 'apiKey')}</span>
            <input name="apiKey" type="password" autocomplete="new-password" spellcheck="false" maxlength="4096" required />
          </label>
          <div><button class="button button-primary" type="submit">{t(locale, 'connections.githubPersonalReplaceKey')}</button></div>
        </form>
      </div>
    </details>
  {/if}
  {#if connection.providerId === 'anthropic'}
    <details class="disclosure" open={connection.lastError === 'unauthorized'}>
      <summary>{t(locale, 'connections.anthropicReplaceKey')}</summary>
      <div class="disclosure-body">
        <p>{t(locale, 'connections.anthropicReportingAccess')}</p>
        <p><a href="https://platform.claude.com/docs/en/manage-claude/usage-cost-api#authentication" target="_blank" rel="noreferrer">
          {t(locale, 'connectionGuide.reference')}
        </a></p>
        <form method="POST" action="?/replaceAnthropic" class="stack-form">
          <label class="field">
            <span>{providerText(locale, 'anthropic', 'apiKey')}</span>
            <input name="apiKey" type="password" autocomplete="new-password" spellcheck="false" maxlength="4096" required />
          </label>
          <div><button class="button button-primary" type="submit">{t(locale, 'connections.anthropicReplaceKey')}</button></div>
        </form>
      </div>
    </details>
  {/if}
  {#if data.sources.length}
    <dl class="data-facts">
      {#each data.sources as source (source.id)}
        {@const statusKey = lookup(sourceStatusKeys, source.status)}
        {#if statusKey}
          <div>
            <dt>{source.label}</dt>
            <dd>{t(locale, statusKey)}
              {#if source.error} · {collectionError(locale, source.error)}{/if}
            </dd>
          </div>
        {/if}
      {/each}
    </dl>
  {/if}
    <details class="capability-report">
      <summary>{t(locale, 'providers.capability')}</summary>
      <dl class="data-facts">
        {#each Object.entries(capabilityNames) as [key, label] (key)}
          {@const state = lookup(data.states, key)}
          {@const level = lookup(data.verification,key)}
          {#if state}
            <div>
              <dt>{t(locale, label)}</dt>
              <dd>{t(locale, capabilityStates[state])}{#if level} · {t(locale,verificationLevelKeys[level])}{/if}</dd>
            </div>
          {/if}
        {/each}
      </dl>
    </details>
  {#if data.cloudinaryEnvironment}
    <p class="panel-note">{t(locale, 'providerDashboard.cloudinaryEnvironment')}</p>
  {/if}
  {#if data.legacyPostmark}
    <p class="panel-note">{t(locale, 'providerDashboard.postmarkServerScope')}
      <a href="/connections/new/postmark">{t(locale, 'connections.add')}</a>
    </p>
  {/if}
  {#if provider?.synthetic}
    <p class="panel-note">{t(locale, 'connections.syntheticNotice')}</p>
  {/if}
</section>

{#if data.cadence && connection.status !== 'paused'}
  <section class="panel form-panel" aria-labelledby="history-import-title">
    <h2 id="history-import-title">{t(locale, 'history.title')}</h2>
    <p>{t(locale, connection.providerId === 'vercel' ? 'history.pacific' : data.cadence === 'month' ? 'history.monthly' : 'history.daily')}</p>
    {#if data.backfill}
      <p role="status">{t(locale, statuses[data.backfill.status])}
        {#if data.backfill.status === 'pending'}
          · <time datetime={data.backfill.nextDate}>{formatCalendarDate(locale,data.backfill.nextDate)}</time>
        {/if}
        {#if data.backfill.error} · {collectionError(locale, data.backfill.error)}{/if}
      </p>
    {/if}
    {#if data.backfill?.status === 'pending'}
      <form method="POST" action="?/cancelHistory">
        <button type="submit" class="button button-secondary">{t(locale, 'common.cancel')}</button>
      </form>
    {:else}
      <form method="POST" action="?/history" class="filter-bar">
        <label class="field">
          <span>{t(locale, 'common.from')}</span>
          <input type="date" name="from" max={data.latestDate} required />
        </label>
        <label class="field">
          <span>{t(locale, 'common.to')}</span>
          <input type="date" name="to" max={data.latestDate} value={data.latestDate} required />
        </label>
        <button type="submit" class="button button-secondary">{t(locale, 'history.start')}</button>
      </form>
    {/if}
  </section>
{/if}

{/if}

{#if data.view !== 'resources'}
  <ProviderMetricCards definitions={data.definitions} {locale} {timeZone} rows={data.metrics} history={data.history} />
{/if}
{#if data.view === 'billing'}
  <ProviderCosts {locale} {timeZone} providerId={connection.providerId} rows={data.costs} />
{/if}
{#if data.view === 'usage'}
  <ProviderQuotaCards {locale} {timeZone} providerId={connection.providerId} windows={data.windows} />
  {#if data.states.quotas === 'supported'}<a href="/usage#quotas">{t(locale,'providers.capabilityQuota')}</a>{/if}
{/if}

{#if data.inventory?.available && (data.view === 'resources' || data.view === 'overview')}
  <section class="panel observations" id="database-inventory" aria-labelledby="database-inventory-title">
    <header class="panel-heading">
      <h2 id="database-inventory-title">{t(locale, 'connections.databases')}</h2>
    </header>
    {#if data.inventory.rows.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby="database-inventory-title" tabindex="0">
        <table>
          <thead>
            <tr>
              <th scope="col">{t(locale, 'common.name')}</th>
              <th scope="col">{providerText(locale, connection.providerId, 'd1_storage')}</th>
            </tr>
          </thead>
          <tbody>
            {#each data.inventory.rows as row (row.id)}
              <tr>
                <th scope="row">
                  <a class="table-title" href={resourceHref(connection.id, row.id)}>{row.name}</a>
                  <span class="table-secondary">{row.id}</span>
                </th>
                <td class="numeric-value single-reading" title={row.value === null ? undefined : formatNumber(locale,row.value) + ' ' + t(locale,'metric.bytes')}>
                  {#if row.value !== null}
                    {formatQuantity(locale,row.value,'bytes')}
                  {:else}
                    {t(locale, 'history.noData')}
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="panel-empty">{t(locale, 'connections.noDatabases')}</p>
    {/if}
    {#if data.inventory.page > 1 || data.inventory.hasNext}
      <nav class="filter-bar" aria-labelledby="database-inventory-title">
        {#if data.inventory.page > 1}
          <a class="button button-secondary" href={(data.view === 'overview' ? '?databases=' : '?view=resources&databases=') + (data.inventory.page - 1) + '#database-inventory'}>{t(locale, 'projects.previous')}</a>
        {/if}
        {#if data.inventory.hasNext}
          <a class="button button-secondary" href={(data.view === 'overview' ? '?databases=' : '?view=resources&databases=') + (data.inventory.page + 1) + '#database-inventory'}>{t(locale, 'projects.next')}</a>
        {/if}
      </nav>
    {/if}
  </section>
{/if}
{#if data.view === 'resources' && data.resources}
  <section class="panel panel-detail">
    <header class="panel-heading"><h2>{t(locale, 'providerDashboard.resources')}</h2></header>
    {#if data.resources.rows.length}
      <ul class="resource-list">
        {#each data.resources.rows as row (row.id)}
          <li><a href={resourceHref(connection.id, row.id)}>{row.name}</a>
            {#if row.name !== row.id}<small>{row.id}</small>{/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="panel-empty">{t(locale, 'history.noData')}</p>
    {/if}
    {#if data.resources.page > 1 || data.resources.hasNext}
      <nav class="filter-bar" aria-label={t(locale, 'providerDashboard.resources')}>
        {#if data.resources.page > 1}<a class="button button-secondary" href={'?view=resources&resources=' + (data.resources.page - 1)}>{t(locale, 'projects.previous')}</a>{/if}
        {#if data.resources.hasNext}<a class="button button-secondary" href={'?view=resources&resources=' + (data.resources.page + 1)}>{t(locale, 'projects.next')}</a>{/if}
      </nav>
    {/if}
  </section>
{:else}
{#if data.view !== 'overview' || !data.inventory?.available || data.metrics.length}
  <Observations {locale} {timeZone} rows={data.metrics}
    title={t(locale, 'dashboard.metrics')} emptyText={t(locale, 'dashboard.emptyTitle')} detailed linkConnections={false} />
{/if}

<Observations {locale} {timeZone} rows={data.history}
  title={t(locale, 'connections.collectionHistory')} emptyText={t(locale, 'dashboard.emptyTitle')}
  detailed history linkConnections={false} />
{/if}

<style>
  .provider-nav { display: flex; flex-wrap: wrap; gap: .35rem 1rem; border-block-end: 1px solid var(--border); }
  .provider-nav a { color: var(--muted); padding: .5rem .25rem; text-decoration: none; border-block-end: 2px solid transparent; }
  .provider-nav a[aria-current] { color: var(--text); border-color: var(--primary); font-weight: 650; }
  .capability-report { margin: .75rem 1.15rem; }
  summary { cursor: pointer; }
  .resource-list { display: grid; gap: .65rem; padding: 1rem 1.15rem; list-style: none; }
  .resource-list li { overflow-wrap: anywhere; }
  .resource-list small { display: block; color: var(--muted); }
</style>
