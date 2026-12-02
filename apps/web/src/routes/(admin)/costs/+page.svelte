<script lang="ts">
  import MeasurementPage from '$lib/ui/MeasurementPage.svelte';
  import CostForecasts from '$lib/ui/CostForecasts.svelte';
  import CostAnomalies from '$lib/ui/CostAnomalies.svelte';
  import OciCostAnomalies from '$lib/ui/OciCostAnomalies.svelte';
  import CostAnomalyIncidents from '$lib/ui/CostAnomalyIncidents.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import ResourceForecasts from '$lib/ui/ResourceForecasts.svelte';
  import { t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<MeasurementPage section="costs" locale={data.locale} timeZone={data.settings.timeZone}
  rows={data.rows} invalidRange={data.invalidRange} currentPage={data.currentPage} hasNext={data.hasNext} sort={data.sort} total={data.total} pageSize={data.pageSize}>
  <div class="action-row">
    <a class="button button-secondary" href="/costs/changes">{t(data.locale, 'costChanges.title')}</a>
    <a class="button button-secondary" href="/costs/contracts">{t(data.locale, 'contracts.title')}</a>
  </div>
  {#if data.anomalies}
    <CostAnomalies locale={data.locale} report={data.anomalies} />
  {/if}
  {#if data.ociAnomalies && (data.ociAnomalies.state !== 'no_connection' || data.ociChoices.length)}
    <OciCostAnomalies locale={data.locale} report={data.ociAnomalies} choices={data.ociChoices} selected={data.ociConnection} />
  {/if}
  <FormFeedback locale={data.locale} feedback={form} />
  {#if data.incidents.length}
    <CostAnomalyIncidents locale={data.locale} incidents={data.incidents} />
  {/if}
  {#if data.forecasts}
    <CostForecasts locale={data.locale} report={data.forecasts} />
  {/if}
  {#if data.balanceForecasts}
    <ResourceForecasts kind="balance" locale={data.locale} timeZone={data.settings.timeZone} report={data.balanceForecasts} />
  {/if}
</MeasurementPage>
