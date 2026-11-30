<script lang="ts">
  import { t } from '$lib/i18n';
  import Observations from '$lib/ui/Observations.svelte';
  import ProviderCosts from '$lib/ui/ProviderCosts.svelte';
  import ProviderMetricCards from '$lib/ui/ProviderMetricCards.svelte';
  import ProviderQuotaCards from '$lib/ui/ProviderQuotaCards.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
</script>

<svelte:head><title>{data.name} · {data.connection.label} · {t(locale, 'brand.name')}</title></svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={'/connections/' + encodeURIComponent(data.connection.id) + '?view=resources'}>
      {data.connection.label} · {t(locale, 'providerDashboard.resources')}
    </a>
    <h1>{data.name}</h1>
    {#if data.name !== data.resourceId}<p class="page-description">{data.resourceId}</p>{/if}
  </div>
  <a class="button button-secondary"
    href={'/dashboards/' + encodeURIComponent(data.connection.providerId) + '?' + new URLSearchParams({connection:data.connection.id,resource:data.resourceId})}>
    {t(locale,'providerDashboard.open')}
  </a>
</header>

<ProviderMetricCards definitions={data.definitions} {locale} {timeZone} rows={data.current} history={data.history} />
<ProviderQuotaCards {locale} {timeZone} providerId={data.connection.providerId} windows={data.windows} />
{#if data.current.some(row => row.kind !== 'cost')}
  <Observations {locale} {timeZone} rows={data.current.filter(row => row.kind !== 'cost')}
    title={t(locale, 'dashboard.observations')} emptyText={t(locale, 'dashboard.emptyTitle')} detailed linkConnections={false} />
{/if}
<ProviderCosts {locale} {timeZone} providerId={data.connection.providerId} rows={data.records} />
{#if !data.records.length}
<Observations {locale} {timeZone} rows={data.costs} title={t(locale, 'costs.title')}
  emptyText={t(locale, 'providerDashboard.noResourceCosts')} detailed history linkConnections={false} />
{/if}
<Observations {locale} {timeZone} rows={data.history} title={t(locale, 'connections.collectionHistory')}
  emptyText={t(locale, 'dashboard.emptyTitle')} detailed history linkConnections={false} />

<style>
  h1, .page-description { overflow-wrap: anywhere; }
</style>
