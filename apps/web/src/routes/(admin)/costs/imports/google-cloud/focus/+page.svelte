<script lang="ts">
  import GcpBillingImportPage from '../GcpBillingImportPage.svelte';
  import GcpFocusMonthComparison from './GcpFocusMonthComparison.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<GcpBillingImportPage variant="focus" {data} {form} comparisonOpen={data.comparisonOpen}>
  {#snippet batchComparison()}
    {#if data.batch}
      <GcpFocusMonthComparison locale={data.locale} batchId={data.batch.batch.id} before={data.history.before}
        page={data.batch.page} open={data.comparisonOpen} comparison={data.monthComparison} />
    {/if}
  {/snippet}
</GcpBillingImportPage>
