<script lang="ts">
  import ProviderQuotaCards from '$lib/ui/ProviderQuotaCards.svelte';
  import MeasurementPage from '$lib/ui/MeasurementPage.svelte';
  import ResourceForecasts from '$lib/ui/ResourceForecasts.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<MeasurementPage section="usage" locale={data.locale} timeZone={data.settings.timeZone}
  rows={data.rows} invalidRange={data.invalidRange} currentPage={data.currentPage} hasNext={data.hasNext}
  sort={data.sort} total={data.total} pageSize={data.pageSize} limits={data.limits}>
  {#if data.showQuotas}
    <ProviderQuotaCards locale={data.locale} timeZone={data.settings.timeZone} windows={data.windows} showEmpty />
  {/if}
  {#if data.allowanceForecasts}
    <ResourceForecasts kind="allowance" locale={data.locale} timeZone={data.settings.timeZone} report={data.allowanceForecasts} />
  {/if}
</MeasurementPage>
