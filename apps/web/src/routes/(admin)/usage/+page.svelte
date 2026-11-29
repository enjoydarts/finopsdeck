<script lang="ts">
  import MeasurementPage from '$lib/ui/MeasurementPage.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<MeasurementPage section="usage" locale={data.locale} timeZone={data.settings.timeZone}
  metrics={data.metrics} history={data.history} />
