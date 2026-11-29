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
</script>

<svelte:head>
  <title>{t(locale, 'balanceRules.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/alerts">{t(locale, 'alerts.title')}</a>
    <h1>{t(locale, 'balanceRules.title')}</h1>
    <p class="page-description">{t(locale, 'balanceRules.description')}</p>
  </div>
</header>

<FormFeedback {locale} feedback={form} />

{#each data.groups as group (group.connectionId)}
  {@const rule = group.rule}
  {@const missing = rule && !group.targets.some((target) => targetValue(target) === targetValue(rule))}
  <section class="panel form-panel" aria-labelledby={'heading-' + group.connectionId}>
    <h2 id={'heading-' + group.connectionId}>{group.label}</h2>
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
