<script lang="ts">
  import { page } from '$app/state';
  import MeasurementPage from '$lib/ui/MeasurementPage.svelte';
  import DashboardScopeFilters from '$lib/ui/DashboardScopeFilters.svelte';
  import DashboardProjectCosts from '$lib/ui/DashboardProjectCosts.svelte';
  import CostForecasts from '$lib/ui/CostForecasts.svelte';
  import CostAnomalies from '$lib/ui/CostAnomalies.svelte';
  import AccountCostAnomalies from '$lib/ui/AccountCostAnomalies.svelte';
  import CostAnomalyIncidents from '$lib/ui/CostAnomalyIncidents.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import ResourceForecasts from '$lib/ui/ResourceForecasts.svelte';
  import { t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let costsQuery = $derived.by(() => {
    const query = new URLSearchParams(page.url.search);
    query.delete('/acknowledgeAnomaly');
    return query;
  });
  let acknowledgeAction = $derived('?/acknowledgeAnomaly' + (costsQuery.size ? '&' + costsQuery : ''));
  let forecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('forecastConnection');
    return [...params];
  });
  let openaiForecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('openaiForecastConnection');
    return [...params];
  });
  let anthropicForecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('anthropicForecastConnection');
    return [...params];
  });
  let cloudflareForecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('cloudflareForecastConnection');
    return [...params];
  });
  let moonshotForecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('moonshotForecastConnection');
    return [...params];
  });
  let githubForecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('githubForecastConnection');
    return [...params];
  });
  let openrouterForecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('openrouterForecastConnection');
    return [...params];
  });
  let vercelForecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('vercelForecastConnection');
    return [...params];
  });
  let aimlapiForecastScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    params.delete('aimlapiForecastConnection');
    return [...params];
  });
  let cloudflareScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    for (const field of ['cloudflareAnomaly','cloudflareConnection','cloudflareDate']) params.delete(field);
    return [...params];
  });
  let cloudflareAnomalyHref = $derived('/costs?' +
    new URLSearchParams([['cloudflareAnomaly','1'],...cloudflareScopeParams]) + '#cloudflare-cost-anomaly-title');
  let openrouterScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    for (const field of ['openrouterAnomaly','openrouterConnection','openrouterDate']) params.delete(field);
    return [...params];
  });
  let openrouterAnomalyHref = $derived(data.openrouterPanel ? '#openrouter-cost-anomaly-title' : '/costs?' +
    new URLSearchParams([['openrouterAnomaly','1'],...openrouterScopeParams]) + '#openrouter-cost-anomaly-title');
  let aimlapiAnomalyScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    for (const field of ['aimlapiAnomaly','aimlapiAnomalyConnection','aimlapiAnomalyDate']) params.delete(field);
    return [...params];
  });
  let aimlapiAnomalyHref = $derived(data.aimlapiPanel ? '#aimlapi-cost-anomaly-title' : '/costs?' +
    new URLSearchParams([['aimlapiAnomaly','1'],...aimlapiAnomalyScopeParams]) + '#aimlapi-cost-anomaly-title');
  let moonshotScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    for (const field of ['moonshotAnomaly','moonshotConnection','moonshotDate','moonshotProduct']) params.delete(field);
    return [...params];
  });
  let moonshotAnomalyHref = $derived(data.moonshotPanel ? '#moonshot-cost-anomaly-title' : '/costs?' +
    new URLSearchParams([['moonshotAnomaly','1'],...moonshotScopeParams]) + '#moonshot-cost-anomaly-title');
  let githubScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    for (const field of ['githubAnomaly','githubConnection','githubDate']) params.delete(field);
    return [...params];
  });
  let githubAnomalyHref = $derived(data.githubPanel ? '#github-cost-anomaly-title' : '/costs?' +
    new URLSearchParams([['githubAnomaly','1'],...githubScopeParams]) + '#github-cost-anomaly-title');
  let vercelScopeParams = $derived.by(() => {
    const params = new URLSearchParams(costsQuery);
    for (const field of ['vercelAnomaly','vercelConnection','vercelDate','vercelProduct']) params.delete(field);
    return [...params];
  });
  let vercelAnomalyHref = $derived(data.vercelPanel ? '#vercel-cost-anomaly-title' : '/costs?' +
    new URLSearchParams([['vercelAnomaly','1'],...vercelScopeParams]) + '#vercel-cost-anomaly-title');

  function incidentPageHref(index: number, cursor?: string | null) {
    const query = new URLSearchParams(costsQuery);
    query.delete('incident');
    if (index > 1 && cursor) {
      query.set('incidentPage',String(index));
      query.set('incidentCursor',cursor);
    } else {
      query.delete('incidentPage');
      query.delete('incidentCursor');
    }
    return '?' + query + '#anomaly-incidents-title';
  }
</script>

<MeasurementPage section="costs" locale={data.locale} timeZone={data.settings.timeZone}
  showMeasurements={!data.filterState.invalid && !data.filterState.filters.project}
  rows={data.rows} invalidRange={data.invalidRange} currentPage={data.currentPage} hasNext={data.hasNext} sort={data.sort} total={data.total} pageSize={data.pageSize}>
  {#snippet filters()}
    <DashboardScopeFilters state={data.filterState} locale={data.locale} route="/costs" hint="dashboardFilters.scopeCosts"
      defaultDates={data.projectCosts ? {from:data.projectCosts.from,to:data.projectCosts.to} : undefined}>
      {#if !data.filterState.filters.project}
        <label class="field">
          <span>{t(data.locale, 'metric.observed')}</span>
          <select name="sort" value={data.sort}>
            <option value="newest">{t(data.locale, 'usage.newest')}</option>
            <option value="oldest">{t(data.locale, 'usage.oldest')}</option>
          </select>
        </label>
      {/if}
    </DashboardScopeFilters>
  {/snippet}
  <div class="action-row">
    <a class="button button-secondary" href={cloudflareAnomalyHref}
      data-sveltekit-preload-data="false">{t(data.locale, 'anomaly.cloudflareTitle')}</a>
    <a class="button button-secondary" href={openrouterAnomalyHref}
      data-openrouter-anomaly-link data-sveltekit-preload-data="false">{t(data.locale, 'anomaly.openRouterTitle')}</a>
    <a class="button button-secondary" href={aimlapiAnomalyHref}
      data-aimlapi-anomaly-link data-sveltekit-preload-data="false">{t(data.locale, 'anomaly.aimlapiTitle')}</a>
    <a class="button button-secondary" href={moonshotAnomalyHref}
      data-moonshot-anomaly-link data-sveltekit-preload-data="false">{t(data.locale, 'anomaly.moonshotTitle')}</a>
    <a class="button button-secondary" href={githubAnomalyHref}
      data-github-anomaly-link data-sveltekit-preload-data="false">{t(data.locale, 'anomaly.githubTitle')}</a>
    <a class="button button-secondary" href={vercelAnomalyHref}
      data-vercel-anomaly-link data-sveltekit-preload-data="false">{t(data.locale, 'anomaly.vercelTitle')}</a>
    <a class="button button-secondary" href="/costs/openai-review" data-sveltekit-preload-data="false">{t(data.locale, 'openaiReview.title')}</a>
    <a class="button button-secondary" href="/costs/changes">{t(data.locale, 'costChanges.title')}</a>
    <a class="button button-secondary" href="/costs/openrouter-unit-cost" data-sveltekit-preload-data="false">{t(data.locale, 'unitCost.title')}</a>
    <a class="button button-secondary" href="/costs/business-unit-costs" data-sveltekit-preload-data="false">{t(data.locale, 'businessCost.title')}</a>
    <a class="button button-secondary" href="/costs/openrouter-prices" data-sveltekit-preload-data="false">{t(data.locale, 'catalogPrice.title')}</a>
    <a class="button button-secondary" href="/costs/aws-s3-prices" data-sveltekit-preload-data="false">{t(data.locale, 'awsS3Price.title')}</a>
    <a class="button button-secondary" href="/costs/what-if">{t(data.locale, 'whatIf.title')}</a>
    <a class="button button-secondary" href="/costs/contracts">{t(data.locale, 'contracts.title')}</a>
    <a class="button button-secondary" href="/costs/imports">{t(data.locale, 'invoiceImport.title')}</a>
    <a class="button button-secondary" href="/costs/imports/aws">{t(data.locale, 'awsFocus.title')}</a>
    <a class="button button-secondary" href="/costs/imports/azure">{t(data.locale, 'azureFocus.title')}</a>
    <a class="button button-secondary" href="/costs/imports/google-cloud">{t(data.locale, 'gcpBilling.title')}</a>
  </div>
  {#if data.cloudflarePanel}
    {@const {report,choices,selected,...scope} = data.cloudflarePanel}
    <AccountCostAnomalies locale={data.locale} {report} {choices} {selected}
      cloudflare={{...scope,scopeParams:cloudflareScopeParams}} />
  {/if}
  {#if data.openrouterPanel}
    {@const {report,choices,selected,...scope} = data.openrouterPanel}
    <AccountCostAnomalies locale={data.locale} {report} {choices} {selected}
      openrouter={{...scope,scopeParams:openrouterScopeParams}} />
  {/if}
  {#if data.aimlapiPanel}
    {@const {report,choices,selected,...scope} = data.aimlapiPanel}
    <AccountCostAnomalies locale={data.locale} {report} {choices} {selected}
      aimlapi={{...scope,scopeParams:aimlapiAnomalyScopeParams}} />
  {/if}
  {#if data.moonshotPanel}
    {@const {report,choices,selected,...scope} = data.moonshotPanel}
    <AccountCostAnomalies locale={data.locale} {report} {choices} {selected}
      moonshot={{...scope,scopeParams:moonshotScopeParams}} />
  {/if}
  {#if data.githubPanel}
    {@const {report,choices,selected,...scope} = data.githubPanel}
    <AccountCostAnomalies locale={data.locale} timeZone={data.settings.timeZone} {report} {choices} {selected}
      github={{...scope,scopeParams:githubScopeParams}} />
  {/if}
  {#if data.vercelPanel}
    {@const {report,choices,selected,...scope} = data.vercelPanel}
    <AccountCostAnomalies locale={data.locale} {report} {choices} {selected}
      vercel={{...scope,scopeParams:vercelScopeParams}} />
  {/if}
  {#if data.anomalies}
    <CostAnomalies locale={data.locale} report={data.anomalies} />
  {/if}
  {#if data.ociAnomalies && (data.ociAnomalies.state !== 'no_connection' || data.ociChoices.length)}
    <AccountCostAnomalies locale={data.locale} report={data.ociAnomalies} choices={data.ociChoices} selected={data.ociConnection} />
  {/if}
  <FormFeedback locale={data.locale} feedback={form} />
  {#if data.incidents.length || data.incidentPage > 1 || data.incidentNextKey}
    <CostAnomalyIncidents locale={data.locale} incidents={data.incidents} currentPage={data.incidentPage}
      previousHref={data.incidentPage > 1 ? incidentPageHref(data.incidentPage - 1,data.incidentPreviousKey) : undefined}
      nextHref={data.incidentNextKey ? incidentPageHref(data.incidentPage + 1,data.incidentNextKey) : undefined}
      {acknowledgeAction} />
  {/if}
  {#if data.forecasts}
    <CostForecasts locale={data.locale} report={data.forecasts} choices={data.forecastChoices}
      selected={data.forecastConnection} invalidSelection={data.invalidForecastConnection} scopeParams={forecastScopeParams}
      openaiScope={{...data.openaiForecastScope, choices: data.openaiForecastChoices, params: openaiForecastScopeParams}}
      anthropicScope={{...data.anthropicForecastScope, choices: data.anthropicForecastChoices, params: anthropicForecastScopeParams}}
      cloudflareScope={{...data.cloudflareForecastScope, choices: data.cloudflareForecastChoices,
        params: cloudflareForecastScopeParams, historyHref: data.cloudflareForecastHistoryHref}}
      moonshotScope={{...data.moonshotForecastScope, choices: data.moonshotForecastChoices, params: moonshotForecastScopeParams}}
      githubScope={{...data.githubForecastScope, choices: data.githubForecastChoices, params: githubForecastScopeParams}}
      openrouterScope={{...data.openrouterForecastScope, choices: data.openrouterForecastChoices,
        params: openrouterForecastScopeParams, historyHref: data.openrouterForecastHistoryHref}}
      vercelScope={{...data.vercelForecastScope, choices: data.vercelForecastChoices, params: vercelForecastScopeParams}}
      aimlapiScope={{...data.aimlapiForecastScope, choices: data.aimlapiForecastChoices,
        params: aimlapiForecastScopeParams, historyHref: data.aimlapiForecastHistoryHref}} />
  {/if}
  {#if data.balanceForecasts}
    <ResourceForecasts kind="balance" locale={data.locale} timeZone={data.settings.timeZone} report={data.balanceForecasts} />
  {/if}
  {#if data.projectCosts}
    <DashboardProjectCosts report={data.projectCosts} locale={data.locale} timeZone={data.settings.timeZone} />
  {/if}
</MeasurementPage>
