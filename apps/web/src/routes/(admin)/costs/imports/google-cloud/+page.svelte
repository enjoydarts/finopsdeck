<script lang="ts">
  import GcpBillingImportPage from './GcpBillingImportPage.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<GcpBillingImportPage variant="standard" {data} {form} />
