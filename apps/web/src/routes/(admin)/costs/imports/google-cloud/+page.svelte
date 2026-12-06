<script lang="ts">
  import GcpBillingImportPage from './GcpBillingImportPage.svelte';
  import GcpBillingMonthComparison from './GcpBillingMonthComparison.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<GcpBillingImportPage variant="standard" {data} {form} comparisonOpen={data.comparisonOpen}>
  {#snippet batchComparison()}
    {#if data.batch}
      <GcpBillingMonthComparison locale={data.locale} batchId={data.batch.batch.id} before={data.history.before}
        page={data.batch.page} open={data.comparisonOpen} driversOpen={data.driversOpen}
        comparison={data.monthComparison} />
    {/if}
  {/snippet}
</GcpBillingImportPage>
