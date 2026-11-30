<script lang="ts">
  import MeasurementPage from '$lib/ui/MeasurementPage.svelte';
  import CostForecasts from '$lib/ui/CostForecasts.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<MeasurementPage section="costs" locale={data.locale} timeZone={data.settings.timeZone}
  rows={data.rows} invalidRange={data.invalidRange} currentPage={data.currentPage} hasNext={data.hasNext} sort={data.sort} total={data.total} pageSize={data.pageSize}>
  {#if data.forecasts}
    <CostForecasts locale={data.locale} report={data.forecasts} />
  {/if}
</MeasurementPage>
