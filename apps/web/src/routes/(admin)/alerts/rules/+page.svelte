<script lang="ts">
  import { formatMoney, t } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);

  function targetValue(target: { resourceId: string; metricId: string; currency: string }) {
    return JSON.stringify([target.resourceId, target.metricId, target.currency]);
  }

  function budgetTargetValue(target: { connectionId: string; resourceId: string; metricId: string; currency: string }) {
    return JSON.stringify([target.connectionId, target.resourceId, target.metricId, target.currency]);
  }
</script>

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
    <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
  </form>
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
