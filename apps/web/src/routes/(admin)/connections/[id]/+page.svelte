<script lang="ts">
  import { formatDateTime, t } from '$lib/i18n';
  import { findProvider } from '$lib/providers';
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

<Observations {locale} {timeZone} rows={data.metrics}
  title={t(locale, 'dashboard.metrics')} emptyText={t(locale, 'dashboard.emptyTitle')} detailed linkConnections={false} />

<Observations {locale} {timeZone} rows={data.history}
  title={t(locale, 'connections.collectionHistory')} emptyText={t(locale, 'dashboard.emptyTitle')}
  detailed history linkConnections={false} />
