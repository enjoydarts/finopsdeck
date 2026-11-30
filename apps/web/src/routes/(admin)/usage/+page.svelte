<script lang="ts">
  import MeasurementPage from '$lib/ui/MeasurementPage.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<MeasurementPage section="usage" locale={data.locale} timeZone={data.settings.timeZone}
  rows={data.rows} invalidRange={data.invalidRange} currentPage={data.currentPage} hasNext={data.hasNext} />
