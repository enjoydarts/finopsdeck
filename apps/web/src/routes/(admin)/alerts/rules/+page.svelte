<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatMoney, t } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);
  let cloudflareConnection = $derived(data.cloudflareDailyBilling.connectionId ?? '');
  let openrouterConnection = $derived(data.openrouterConnectionId ?? '');
  let openrouterGroupEnabled = $derived(data.openrouterGroupEnabled);
  let moonshotConnectionId = $derived(data.moonshotConnectionId ?? '');
  let moonshotProductEnabled = $derived(data.moonshotProductEnabled);
  let canMonitorMoonshotProducts = $derived(data.moonshotProductEligible && moonshotConnectionId === data.moonshotConnectionId);
  let savedGitHubConnection = $derived(data.githubChoices.find(({ id }) => id === data.githubConnectionId));
  let githubConnectionId = $derived(savedGitHubConnection?.id ?? '');
  let githubConnection = $derived(data.githubChoices.find(({ id }) => id === githubConnectionId));
  let githubProductEnabled = $derived(Boolean(savedGitHubConnection && data.githubProductEnabled));
  let openaiConnection = $derived(data.openaiChoices.find(({ id }) => id === data.openaiConnectionId));
  let vercelConnection = $derived(data.vercelChoices.find(({ id }) => id === data.vercelConnectionId));
  let vercelConnectionId = $derived(vercelConnection?.id ?? '');
  let vercelProductEnabled = $derived(data.vercelProductEnabled);
  let canMonitorVercelProducts = $derived(data.vercelProductEligible && vercelConnectionId === data.vercelConnectionId);
  let vercelReviewHref = $derived('/costs?' + new URLSearchParams(
    vercelConnection ? { vercelAnomaly: '1', vercelConnection: vercelConnection.id } : { vercelAnomaly: '1' }
  ) + '#vercel-cost-anomaly-title');
  let aimlapiConnection = $derived(data.aimlapiChoices.find(({ id }) => id === data.aimlapiConnectionId));
  let aimlapiConnectionId = $derived(aimlapiConnection?.id ?? '');
  let aimlapiModelEnabled = $derived(data.aimlapiModelEnabled);
  let canMonitorAimlapiModels = $derived(Boolean(aimlapiConnection && aimlapiConnection.status !== 'paused' &&
    aimlapiConnectionId === aimlapiConnection.id));
  let aimlapiReviewHref = $derived('/costs?' + new URLSearchParams(
    aimlapiConnection && aimlapiConnection.status !== 'paused'
      ? { aimlapiAnomaly: '1', aimlapiAnomalyConnection: aimlapiConnection.id } : { aimlapiAnomaly: '1' }
  ) + '#aimlapi-cost-anomaly-title');
  const billingTimeZone = 'UTC';
  const cloudflareBillingStates = {
    running: 'history.pending',
    recorded: 'alertRules.cloudflareDailyBillingRecorded',
    no_data: 'history.noData',
    partial: 'metric.partial',
    failed: 'alertRules.cloudflareDailyBillingFailed',
    canceled: 'history.canceled'
  } as const;
  let availableThresholdCurrencies = $derived.by(() => {
    const configured = new Set(data.anomalyThresholds.map(({ currency }) => currency));
    return data.anomalyThresholdCurrencies.filter((currency) => !configured.has(currency));
  });

  function targetValue(target: { resourceId: string; metricId: string; currency: string }) {
    return JSON.stringify([target.resourceId, target.metricId, target.currency]);
  }

  function budgetTargetValue(target: { connectionId: string; resourceId: string; metricId: string; currency: string; payerToken?: string }) {
    return JSON.stringify([target.connectionId, target.resourceId, target.metricId, target.currency, ...(target.payerToken ? [target.payerToken] : [])]);
  }
</script>

{#snippet anomalyThresholdInputs(absoluteIncrease: string, relativeIncreaseBps: number)}
  <label class="field">
    <span>{t(locale, 'alertRules.anomalyThresholdAbsolute')}</span>
    <input type="text" name="absoluteIncrease" value={absoluteIncrease.replace('.', data.decimalMark)}
      inputmode="decimal" maxlength="16" aria-describedby="anomaly-threshold-description" required />
  </label>
  <label class="field">
    <span>{t(locale, 'alertRules.anomalyThresholdRelative')}</span>
    <input type="text" name="relativeIncrease" value={String(relativeIncreaseBps / 100).replace('.', data.decimalMark)}
      inputmode="decimal" maxlength="7" aria-describedby="anomaly-threshold-description" required />
  </label>
{/snippet}

<svelte:head>
  <title>{t(locale, 'alertRules.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/alerts">{t(locale, 'alerts.title')}</a>
    <h1>{t(locale, 'alertRules.title')}</h1>
  </div>
</header>

<FormFeedback {locale} feedback={form} />

<section class="panel form-panel" aria-labelledby="anomaly-rules">
  <h2 id="anomaly-rules">{t(locale, 'anomaly.title')}</h2>
  <p class="page-description" id="oci-anomaly-explanation">{t(locale, 'alertRules.ociAnomalyDescription')}</p>
  <form method="POST" action="?/saveAnomaly" class="stack-form">
    <label class="field">
      <span>{t(locale, 'alertRules.ociAnomalyConnection')}</span>
      <select name="ociConnection" aria-describedby="oci-anomaly-explanation">
        <option value="" selected={data.anomalies.ociConnectionId === null}>{t(locale, 'alertRules.ociAnomalyNone')}</option>
        {#each data.ociChoices as connection (connection.id)}
          <option value={connection.id} selected={data.anomalies.ociConnectionId === connection.id}>{connection.label}</option>
        {/each}
      </select>
    </label>
    <label class="flex items-center gap-2">
      <input type="checkbox" name="notify" checked={data.anomalies.enabled} />
      <span>{t(locale, 'alertRules.notify')}</span>
    </label>
    <input type="hidden" name="ociDimensionDigestField" value="1" />
    <div>
      <label class="flex items-center gap-2">
        <input type="checkbox" name="ociDimensionDigest" checked={data.anomalies.ociDimensionDigestEnabled}
          aria-describedby="oci-dimension-digest-description" />
        <span>{t(locale, 'alertRules.ociDimensionDigest')}</span>
      </label>
      <p class="page-description" id="oci-dimension-digest-description">{t(locale, 'alertRules.ociDimensionDigestDescription')}</p>
    </div>
    <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
  </form>
  <form method="POST" action="?/saveCloudflareAnomaly" class="stack-form mt-6"
    aria-label={t(locale, 'alertRules.cloudflareAnomalyConnection')}>
    <p class="page-description" id="cloudflare-anomaly-explanation">{t(locale, 'alertRules.cloudflareAnomalyDescription')}</p>
    <label class="field">
      <span>{t(locale, 'alertRules.cloudflareAnomalyConnection')}</span>
      <select name="cloudflareConnection" bind:value={cloudflareConnection} aria-describedby="cloudflare-anomaly-explanation">
        <option value="">{t(locale, 'alertRules.cloudflareAnomalyNone')}</option>
        {#each data.cloudflareChoices as connection (connection.id)}
          <option value={connection.id}>{connection.label}</option>
        {/each}
      </select>
    </label>
    <input type="hidden" name="cloudflareDailyBillingField" value="1" />
    <div>
      <label class="flex items-center gap-2">
        <input type="checkbox" name="cloudflareDailyBilling" checked={data.cloudflareDailyBilling.enabled}
          disabled={!cloudflareConnection} aria-describedby="cloudflare-daily-billing-description" />
        <span>{t(locale, 'alertRules.cloudflareDailyBilling')}</span>
      </label>
      <p class="page-description" id="cloudflare-daily-billing-description">{t(locale, 'alertRules.cloudflareDailyBillingDescription')}</p>
    </div>
    <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
  </form>
  {#if data.cloudflareDailyBilling.lastAttempt && cloudflareConnection === data.cloudflareDailyBilling.connectionId}
    {@const attempt = data.cloudflareDailyBilling.lastAttempt}
    {@const updatedAt = attempt.finishedAt ?? attempt.startedAt}
    <dl class="data-facts" data-cloudflare-daily-billing-state={attempt.state}>
      <div>
        <dt>{t(locale, 'alertRules.cloudflareDailyBillingLastAttempt')}</dt>
        <dd>{t(locale, cloudflareBillingStates[attempt.state])}</dd>
      </div>
      <div>
        <dt>{t(locale, 'alertRules.cloudflareDailyBillingChargeDate')}</dt>
        <dd><time datetime={attempt.chargeDate}>{formatCalendarDate(locale, attempt.chargeDate)}</time></dd>
      </div>
      <div>
        <dt>{t(locale, 'common.updated')}</dt>
        <dd><time datetime={updatedAt}>{formatDateTime(locale, billingTimeZone, updatedAt)}</time> · {billingTimeZone}</dd>
      </div>
    </dl>
  {/if}
  <form method="POST" action="?/saveOpenAIAnomaly" class="stack-form mt-6"
    aria-label={t(locale, 'alertRules.openAIAnomalyConnection')}>
    <label class="field">
      <span>{t(locale, 'alertRules.openAIAnomalyConnection')}</span>
      <select name="openAIConnectionId" value={openaiConnection?.id ?? ''}
        aria-describedby={openaiConnection?.status === 'paused' ? 'openai-anomaly-explanation openai-anomaly-paused' : 'openai-anomaly-explanation'}>
        <option value="">{t(locale, 'alertRules.openAIAnomalyNone')}</option>
        {#each data.openaiChoices as connection (connection.id)}
          <option value={connection.id} disabled={connection.status === 'paused'}>
            {connection.label}{connection.status === 'paused' ? ' · ' + t(locale, 'connections.statusPaused') : ''}
          </option>
        {/each}
      </select>
    </label>
    <p class="page-description" id="openai-anomaly-explanation">{t(locale, 'alertRules.openAIAnomalyDescription')}</p>
    {#if openaiConnection?.status === 'paused'}
      <p class="panel-note" id="openai-anomaly-paused">{t(locale, 'dashboard.budgetPaused')}</p>
    {/if}
    <div class="flex flex-wrap gap-2">
      <button type="submit" class="button button-primary">{t(locale, 'common.save')}</button>
      <a class="button button-secondary" href={openaiConnection
        ? '/costs/openai-review?connectionId=' + encodeURIComponent(openaiConnection.id)
        : '/costs/openai-review'}>{t(locale, 'openaiReview.title')}</a>
    </div>
  </form>
  <form method="POST" action="?/saveOpenRouterAnomaly" class="stack-form mt-6"
    aria-label={t(locale, 'alertRules.openRouterAnomalyConnection')}>
    <label class="field">
      <span>{t(locale, 'alertRules.openRouterAnomalyConnection')}</span>
      <select name="openrouterConnection" bind:value={openrouterConnection} aria-describedby="openrouter-anomaly-explanation"
        onchange={({ currentTarget }) => {
          openrouterGroupEnabled = currentTarget.value === data.openrouterConnectionId && data.openrouterGroupEnabled;
        }}>
        <option value="">{t(locale, 'alertRules.openRouterAnomalyNone')}</option>
        {#each data.openrouterChoices as connection (connection.id)}
          <option value={connection.id}>{connection.label}</option>
        {/each}
      </select>
    </label>
    <p class="page-description" id="openrouter-anomaly-explanation">{t(locale, 'alertRules.openRouterAnomalyDescription')}</p>
    <input type="hidden" name="openrouterGroupField" value="1" />
    <div>
      <label class="flex items-center gap-2">
        <input type="checkbox" name="openrouterGroupEnabled" value="1" bind:checked={openrouterGroupEnabled}
          disabled={!openrouterConnection} aria-describedby="openrouter-group-description" />
        <span>{t(locale, 'alertRules.openRouterGroup')}</span>
      </label>
      <p class="page-description" id="openrouter-group-description">{t(locale, 'alertRules.openRouterGroupDescription')}</p>
    </div>
    <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
  </form>
  <form method="POST" action="?/saveMoonshotAnomaly" class="stack-form mt-6"
    aria-label={t(locale, 'alertRules.moonshotAnomalyConnection')}
    data-moonshot-product-monitoring={data.moonshotProductEnabled && data.moonshotProductEligible ? 'active' : 'off'}>
    <label class="field">
      <span>{t(locale, 'alertRules.moonshotAnomalyConnection')}</span>
      <select name="moonshotConnection" bind:value={moonshotConnectionId} aria-describedby="moonshot-anomaly-explanation">
        <option value="">{t(locale, 'alertRules.moonshotAnomalyNone')}</option>
        {#each data.moonshotChoices as connection (connection.id)}
          <option value={connection.id}>{connection.label}</option>
        {/each}
      </select>
    </label>
    <p class="page-description" id="moonshot-anomaly-explanation">{t(locale, 'alertRules.moonshotAnomalyDescription')}</p>
    <input type="hidden" name="moonshotProductField" value="1" />
    <input type="hidden" name="moonshotProductConnection" value={data.moonshotConnectionId ?? ''} />
    <div>
      <label class="flex items-center gap-2">
        <input type="checkbox" name="moonshotProductEnabled" value="1"
          checked={canMonitorMoonshotProducts && moonshotProductEnabled} disabled={!canMonitorMoonshotProducts}
          onchange={({ currentTarget }) => { moonshotProductEnabled = currentTarget.checked; }}
          aria-describedby={canMonitorMoonshotProducts ? 'moonshot-product-description' : 'moonshot-product-description moonshot-product-requires-connection'} />
        <span>{t(locale, 'alertRules.moonshotProductMonitoring')}</span>
      </label>
      <p class="page-description" id="moonshot-product-description">{t(locale, 'alertRules.moonshotProductMonitoringDescription')}</p>
      {#if !canMonitorMoonshotProducts}
        <p class="panel-note" id="moonshot-product-requires-connection">{t(locale, 'alertRules.moonshotProductRequiresConnection')}</p>
      {/if}
    </div>
    <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
  </form>
  <form method="POST" action="?/saveVercelAnomaly" class="stack-form mt-6"
    aria-label={t(locale, 'alertRules.vercelAnomalyConnection')}
    data-vercel-product-monitoring={data.vercelProductEnabled ? 'active' : 'off'}>
    <label class="field">
      <span>{t(locale, 'alertRules.vercelAnomalyConnection')}</span>
      <select name="vercelConnection" bind:value={vercelConnectionId}
        aria-invalid={form?.error === 'alertRules.vercelAnomalyInvalid' || undefined}
        aria-describedby={vercelConnection?.status === 'paused' ? 'vercel-anomaly-explanation vercel-anomaly-paused' : 'vercel-anomaly-explanation'}>
        <option value="">{t(locale, 'alertRules.vercelAnomalyNone')}</option>
        {#each data.vercelChoices as connection (connection.id)}
          <option value={connection.id} disabled={connection.status === 'paused'}>
            {connection.label}{connection.status === 'paused' ? ' · ' + t(locale, 'connections.statusPaused') : ''}
          </option>
        {/each}
      </select>
    </label>
    <p class="page-description" id="vercel-anomaly-explanation">{t(locale, 'alertRules.vercelAnomalyDescription')}</p>
    {#if vercelConnection?.status === 'paused'}
      <p class="panel-note" id="vercel-anomaly-paused">{t(locale, 'dashboard.budgetPaused')}</p>
    {/if}
    <input type="hidden" name="vercelProductField" value="1" />
    <input type="hidden" name="vercelProductConnection" value={data.vercelConnectionId ?? ''} />
    <div>
      <label class="flex items-center gap-2">
        <input type="checkbox" name="vercelProductEnabled" value="1"
          checked={canMonitorVercelProducts && vercelProductEnabled} disabled={!canMonitorVercelProducts}
          onchange={({ currentTarget }) => { vercelProductEnabled = currentTarget.checked; }}
          aria-describedby={canMonitorVercelProducts ? 'vercel-product-description' : 'vercel-product-description vercel-product-requires-connection'} />
        <span>{t(locale, 'alertRules.vercelProductMonitoring')}</span>
      </label>
      <p class="page-description" id="vercel-product-description">{t(locale, 'alertRules.vercelProductMonitoringDescription')}</p>
      {#if !canMonitorVercelProducts}
        <p class="panel-note" id="vercel-product-requires-connection">{t(locale, 'alertRules.vercelProductRequiresConnection')}</p>
      {/if}
    </div>
    <div class="flex flex-wrap gap-2">
      <button type="submit" class="button button-primary">{t(locale, 'common.save')}</button>
      <a class="button button-secondary" href={vercelReviewHref}
        data-sveltekit-preload-data="false">{t(locale, 'anomaly.vercelTitle')}</a>
    </div>
  </form>
  <form method="POST" action="?/saveAimlapiAnomaly" class="stack-form mt-6"
    aria-labelledby="aimlapi-anomaly-settings-title" data-aimlapi-anomaly-settings
    data-aimlapi-anomaly-monitoring={aimlapiConnection?.status === 'paused' ? 'paused' : aimlapiConnection ? 'active' : 'off'}
    data-aimlapi-model-monitoring={data.aimlapiModelEnabled && aimlapiConnection && aimlapiConnection.status !== 'paused' ? 'active' : 'off'}>
    <label class="field">
      <span id="aimlapi-anomaly-settings-title">{t(locale, 'alertRules.aimlapiAnomalyConnection')}</span>
      <select name="aimlapiConnection" bind:value={aimlapiConnectionId}
        aria-invalid={form?.error === 'alertRules.aimlapiAnomalyInvalid' || undefined}
        aria-describedby={aimlapiConnection?.status === 'paused'
          ? 'aimlapi-anomaly-explanation aimlapi-anomaly-paused' : 'aimlapi-anomaly-explanation'}>
        <option value="">{t(locale, 'alertRules.aimlapiAnomalyNone')}</option>
        {#each data.aimlapiChoices as connection (connection.id)}
          <option value={connection.id} disabled={connection.status === 'paused'}>
            {connection.label}{connection.status === 'paused' ? ' · ' + t(locale, 'connections.statusPaused') : ''}
          </option>
        {/each}
      </select>
    </label>
    <p class="page-description" id="aimlapi-anomaly-explanation">{t(locale, 'alertRules.aimlapiAnomalyDescription')}</p>
    {#if aimlapiConnection?.status === 'paused'}
      <p class="panel-note" id="aimlapi-anomaly-paused">{t(locale, 'dashboard.budgetPaused')}</p>
    {/if}
    <input type="hidden" name="aimlapiModelField" value="1" />
    <div>
      <label class="flex items-center gap-2">
        <input type="checkbox" name="aimlapiModelEnabled" value="1" checked={canMonitorAimlapiModels && aimlapiModelEnabled}
          onchange={({ currentTarget }) => { aimlapiModelEnabled = currentTarget.checked; }}
          disabled={!canMonitorAimlapiModels}
          aria-describedby={canMonitorAimlapiModels ? 'aimlapi-model-description' : 'aimlapi-model-description aimlapi-model-requires-connection'} />
        <span>{t(locale, 'alertRules.aimlapiModelMonitoring')}</span>
      </label>
      <p class="page-description" id="aimlapi-model-description">
        {t(locale, 'providers.verificationExperimental')} · {t(locale, 'alertRules.aimlapiModelMonitoringDescription')}
      </p>
      {#if !canMonitorAimlapiModels}
        <p class="panel-note" id="aimlapi-model-requires-connection">{t(locale, 'alertRules.aimlapiModelRequiresConnection')}</p>
      {/if}
    </div>
    <div class="flex flex-wrap gap-2">
      <button type="submit" class="button button-primary">{t(locale, 'common.save')}</button>
      <a class="button button-secondary" href={aimlapiReviewHref}
        data-sveltekit-preload-data="false">{t(locale, 'anomaly.aimlapiTitle')}</a>
    </div>
  </form>
  <form method="POST" action="?/saveGitHubAnomaly" class="stack-form mt-6"
    aria-label={t(locale, 'alertRules.githubAnomalyConnection')}>
    <label class="field">
      <span>{t(locale, 'alertRules.githubAnomalyConnection')}</span>
      <select name="githubConnection" bind:value={githubConnectionId}
        aria-describedby={githubConnection?.status === 'paused' ? 'github-anomaly-explanation github-anomaly-paused' : 'github-anomaly-explanation'}
        onchange={({ currentTarget }) => {
          githubProductEnabled = currentTarget.value === data.githubConnectionId && data.githubProductEnabled;
        }}>
        <option value="">{t(locale, 'alertRules.githubAnomalyNone')}</option>
        {#each data.githubChoices as connection (connection.id)}
          <option value={connection.id} disabled={connection.status === 'paused'}>{connection.label}</option>
        {/each}
      </select>
    </label>
    <p class="page-description" id="github-anomaly-explanation">{t(locale, 'alertRules.githubAnomalyDescription')}</p>
    {#if githubConnection?.status === 'paused'}
      <p class="panel-note" id="github-anomaly-paused">{t(locale, 'dashboard.budgetPaused')}</p>
    {/if}
    <input type="hidden" name="githubProductField" value="1" />
    <input type="hidden" name="githubProductConnection" value={githubConnectionId} />
    <div>
      <label class="flex items-center gap-2">
        <input type="checkbox" name="githubProductEnabled" value="1" bind:checked={githubProductEnabled}
          disabled={!githubConnection || githubConnection.status === 'paused'} aria-describedby="github-product-description" />
        <span>{t(locale, 'alertRules.githubProductMonitoring')}</span>
      </label>
      <p class="page-description" id="github-product-description">{t(locale, 'alertRules.githubProductMonitoringDescription')}</p>
    </div>
    <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
  </form>
</section>

<section class="panel form-panel" aria-labelledby="anomaly-thresholds">
  <h2 id="anomaly-thresholds">{t(locale, 'alertRules.anomalyThresholds')}</h2>
  <p class="page-description" id="anomaly-threshold-description">{t(locale, 'alertRules.anomalyThresholdDescription')}</p>
  {#each data.anomalyThresholds as threshold (threshold.currency)}
    <div class="mt-5">
      <h3 id={'anomaly-threshold-' + threshold.currency}>{threshold.currency}</h3>
      <form method="POST" action="?/saveAnomalyThreshold" class="stack-form"
        aria-labelledby={'anomaly-threshold-' + threshold.currency}>
        <input type="hidden" name="currency" value={threshold.currency} />
        <input type="hidden" name="revision" value={threshold.revision} />
        {@render anomalyThresholdInputs(threshold.minimumAbsoluteIncrease, threshold.minimumRelativeIncreaseBps)}
        <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
      </form>
      <form method="POST" action="?/removeAnomalyThreshold" class="mt-3"
        aria-labelledby={'anomaly-threshold-' + threshold.currency}>
        <input type="hidden" name="currency" value={threshold.currency} />
        <input type="hidden" name="revision" value={threshold.revision} />
        <button type="submit" class="button button-danger">{t(locale, 'alertRules.anomalyThresholdReset')}</button>
      </form>
    </div>
  {/each}
  {#if availableThresholdCurrencies.length}
    <div class="mt-5">
      <h3 id="new-anomaly-threshold">{t(locale, 'alertRules.anomalyThresholdAdd')}</h3>
      <form method="POST" action="?/saveAnomalyThreshold" class="stack-form" aria-labelledby="new-anomaly-threshold">
        <input type="hidden" name="revision" value="" />
        <label class="field">
          <span>{t(locale, 'common.currency')}</span>
          <select name="currency" required>
            <option value="" disabled selected={!availableThresholdCurrencies.includes('USD')}>
              {t(locale, 'alertRules.anomalyThresholdSelectCurrency')}
            </option>
            {#each availableThresholdCurrencies as currency (currency)}
              <option value={currency} selected={currency === 'USD'}>{currency}</option>
            {/each}
          </select>
        </label>
        {@render anomalyThresholdInputs(data.anomalyThresholdDefaults.minimumAbsoluteIncrease, data.anomalyThresholdDefaults.minimumRelativeIncreaseBps)}
        <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
      </form>
    </div>
  {/if}
</section>

<section class="panel form-panel" aria-labelledby="quota-rules">
  <h2 id="quota-rules">{t(locale, 'alertRules.quota')}</h2>
  <p class="page-description" id="quota-rules-description">{t(locale, 'alertRules.quotaDescription')}</p>
  <form method="POST" action="?/saveQuota" class="stack-form">
    <input type="hidden" name="revision" value={data.quotas.revision} />
    <label class="field">
      <span>{t(locale, 'alertRules.thresholds')}</span>
      <input type="text" name="thresholds" value={data.quotas.thresholds.join(', ')} maxlength="80"
        aria-describedby="quota-rules-description" required />
    </label>
    <label class="flex items-center gap-2">
      <input type="checkbox" name="notify" checked={Boolean(data.quotas.notify)} />
      <span>{t(locale, 'alertRules.notify')}</span>
    </label>
    <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
  </form>
</section>

<section class="panel form-panel" aria-labelledby="budget-rules">
  <h2 id="budget-rules">{t(locale, 'alertRules.budgets')}</h2>
  <p class="page-description">{t(locale, 'alertRules.budgetDescription')}</p>
  {#each data.budgets as target (budgetTargetValue(target))}
    <div class="mt-5">
      <h3>{target.label}</h3>
      <p class="table-secondary">{providerText(locale, target.providerId, target.metricId)} · {target.resourceId} · {target.currency}</p>
      {#if target.providerId === 'moonshot'}
        <p class="panel-note">{t(locale, 'alertRules.budgetMoonshotLocal')}</p>
      {/if}
      {#if !target.available}
        <p class="panel-note">{t(locale, 'alertRules.budgetMissing')}</p>
      {/if}
      <form method="POST" action="?/saveBudget" class="stack-form">
        <input type="hidden" name="target" value={budgetTargetValue(target)} />
        <input type="hidden" name="revision" value={target.rule?.revision ?? ''} />
        <label class="field">
          <span>{t(locale, 'alertRules.budgetAmount')} ({target.currency})</span>
          <input type="text" name="threshold" value={target.rule?.threshold.replace('.', data.decimalMark) ?? ''}
            inputmode="decimal" maxlength="128" disabled={!target.available} required />
        </label>
        <label class="flex items-center gap-2">
          <input type="checkbox" name="notify" checked={Boolean(target.rule?.notify)} disabled={!target.available} />
          <span>{t(locale, 'alertRules.notify')}</span>
        </label>
        <div><button type="submit" class="button button-primary" disabled={!target.available}>{t(locale, 'common.save')}</button></div>
      </form>
      {#if target.rule}
        <form method="POST" action="?/removeBudget" class="mt-3">
          <input type="hidden" name="target" value={budgetTargetValue(target)} />
          <input type="hidden" name="revision" value={target.rule.revision} />
          <button type="submit" class="button button-danger">{t(locale, 'balanceRules.remove')}</button>
        </form>
      {/if}
    </div>
  {:else}
    <p class="panel-note">{t(locale, 'alertRules.budgetEmpty')}</p>
  {/each}
</section>

<section aria-labelledby="balance-rules">
  <header class="page-header">
    <div>
      <h2 id="balance-rules">{t(locale, 'balanceRules.title')}</h2>
      <p class="page-description">{t(locale, 'balanceRules.description')}</p>
    </div>
  </header>

  {#each data.groups as group (group.connectionId)}
    {@const rule = group.rule}
    {@const missing = rule && !group.targets.some((target) => targetValue(target) === targetValue(rule))}
    <section class="panel form-panel" aria-labelledby={'heading-' + group.connectionId}>
      <h3 id={'heading-' + group.connectionId}>{group.label}</h3>
      {#if missing}
        <p class="panel-note">{t(locale, 'balanceRules.missing')}</p>
      {/if}
      <form method="POST" action="?/save" class="stack-form">
        <input type="hidden" name="connectionId" value={group.connectionId} />
        <input type="hidden" name="revision" value={rule?.revision ?? ''} />
        <label class="field">
          <span>{t(locale, 'balanceRules.balance')}</span>
          <select name="target" required>
            {#if rule && missing}
              <option disabled selected value="">{providerText(locale, group.providerId, rule.metricId)} · {rule.resourceId} · {rule.currency}</option>
            {/if}
            {#each group.targets as target (targetValue(target))}
              <option value={targetValue(target)} selected={rule && targetValue(rule) === targetValue(target)}>
                {providerText(locale, group.providerId, target.metricId)} · {target.resourceId} · {target.currency} · {formatMoney(locale, target.currency, target.value)}
              </option>
            {/each}
          </select>
        </label>
        <label class="field">
          <span>{t(locale, 'balanceRules.threshold')}</span>
          <input type="text" name="threshold" value={rule?.threshold.replace('.', data.decimalMark) ?? ''} inputmode="decimal" maxlength="128" required />
        </label>
        <label class="flex items-center gap-2">
          <input type="checkbox" name="notify" checked={Boolean(rule?.notify)} />
          <span>{t(locale, 'balanceRules.notify')}</span>
        </label>
        <div><button type="submit" class="button button-primary" disabled={!group.targets.length}>{t(locale, 'common.save')}</button></div>
      </form>
      {#if rule}
        <form method="POST" action="?/remove" class="mt-4">
          <input type="hidden" name="connectionId" value={group.connectionId} />
          <input type="hidden" name="revision" value={rule.revision} />
          <button type="submit" class="button button-danger">{t(locale, 'balanceRules.remove')}</button>
        </form>
      {/if}
    </section>
  {:else}
    <p class="panel panel-empty">{t(locale, 'balanceRules.empty')}</p>
  {/each}
</section>
