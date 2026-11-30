<script lang="ts">
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import { findProvider, providerText } from '$lib/providers';
  import ConnectionStatus from '$lib/ui/ConnectionStatus.svelte';
  import Observations from '$lib/ui/Observations.svelte';
  import ProviderLogo from '$lib/ui/ProviderLogo.svelte';
  import { collectionError, providerName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let connection = $derived(data.connection);
  let provider = $derived(findProvider(connection.providerId));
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
  </div>
</header>

<section class="panel panel-detail" aria-labelledby="collection-state-title">
  <header class="panel-heading">
    <h2 id="collection-state-title">{t(locale, 'dashboard.dataSources')}</h2>
  </header>
  <dl class="data-facts">
    <div>
      <dt>{t(locale, 'connections.type')}</dt>
      <dd>{t(locale, provider?.synthetic ? 'connections.synthetic' : 'dashboard.providerData')}</dd>
    </div>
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
        <dd>{collectionError(locale, connection.lastError)}</dd>
      </div>
    {/if}
  </dl>
  {#if provider?.synthetic}
    <p class="panel-note">{t(locale, 'connections.syntheticNotice')}</p>
  {/if}
</section>

{#if data.inventory?.available}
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
                  <span class="table-title">{row.name}</span>
                  <span class="table-secondary">{row.id}</span>
                </th>
                <td class="numeric-value">
                  {#if row.value !== null}
                    {formatNumber(locale, row.value)} <small>{t(locale, 'metric.bytes')}</small>
                  {:else}
                    {t(locale, 'common.emptyValue')}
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
          <a class="button button-secondary" href={'?databases=' + (data.inventory.page - 1) + '#database-inventory'}>{t(locale, 'projects.previous')}</a>
        {/if}
        {#if data.inventory.hasNext}
          <a class="button button-secondary" href={'?databases=' + (data.inventory.page + 1) + '#database-inventory'}>{t(locale, 'projects.next')}</a>
        {/if}
      </nav>
    {/if}
  </section>
{/if}
{#if !data.inventory?.available || data.metrics.length}
  <Observations {locale} {timeZone} rows={data.metrics}
    title={t(locale, 'dashboard.metrics')} emptyText={t(locale, 'dashboard.emptyTitle')} detailed linkConnections={false} />
{/if}

<Observations {locale} {timeZone} rows={data.history}
  title={t(locale, 'connections.collectionHistory')} emptyText={t(locale, 'dashboard.emptyTitle')}
  detailed history linkConnections={false} />
