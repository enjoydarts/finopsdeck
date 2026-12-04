<script lang="ts">
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const dimensions = [
    { id: 'prompt', label: 'catalogPrice.input' },
    { id: 'completion', label: 'catalogPrice.output' }
  ] as const;
  const money = (value: string, delta = false) => formatNumber(data.locale, value, {
    style: 'currency', currency: 'USD', currencyDisplay: 'code', signDisplay: delta ? 'exceptZero' : 'auto', maximumFractionDigits: 100
  });
</script>

<svelte:head><title>{t(data.locale, 'catalogPrice.title')}</title></svelte:head>

<header class="page-heading">
  <div>
    <h1>{t(data.locale, 'catalogPrice.title')}</h1>
    <p>{t(data.locale, 'catalogPrice.description')}</p>
  </div>
  <div class="action-row">
    {#if data.prices.length}
      <a class="button button-secondary" href="/costs/what-if/openrouter" data-sveltekit-preload-data="false">{t(data.locale, 'catalogScenario.title')}</a>
    {/if}
    <a class="button button-secondary" href="/costs">{t(data.locale, 'costs.title')}</a>
  </div>
</header>

<section class="panel">
  <form method="POST" action="?/refresh" class="filter-bar">
    <label class="field">
      <span>{t(data.locale, 'catalogPrice.model')}</span>
      <input name="model" maxlength="161" value={form?.model ?? ''}
        autocomplete="off" autocapitalize="none" spellcheck="false" required />
    </label>
    <button class="button button-primary" type="submit">{t(data.locale, 'catalogPrice.refresh')}</button>
  </form>
  <FormFeedback locale={data.locale} feedback={form} />
  <p class="muted">{t(data.locale, 'catalogPrice.scope')} <a href={data.source}>{t(data.locale, 'catalogPrice.source')}</a></p>
  <p class="muted">{t(data.locale, 'catalogPrice.monitorHelp')}</p>
</section>

{#each data.prices as { model, current, prior, change, monitorDue, monitorError } (model)}
  <section class="panel" data-catalog-model={model}>
    <h2>{model}</h2>
    <p class="muted version">{current.version}</p>
    <div class="price-cards">
      {#each dimensions as { id, label } (id)}
        <dl>
          <dt>{t(data.locale, label)}</dt>
          <dd class="headline-value" data-catalog-rate={id} data-amount={current[id]}>{money(current[id])}</dd>
          {#if prior && change}
            <dt>{t(data.locale, 'catalogPrice.previous')}</dt>
            <dd>{money(prior[id])}</dd>
            <dt>{t(data.locale, 'catalogPrice.change')}</dt>
            <dd data-catalog-change={id} data-amount={change[id]}>{money(change[id], true)}</dd>
          {/if}
        </dl>
      {/each}
    </div>
    <p class="muted">
      {t(data.locale, 'catalogPrice.observed')} <time datetime={current.observedAt}>{formatDateTime(data.locale, data.settings.timeZone, current.observedAt)}</time>
      {#if prior}
        · {t(data.locale, 'catalogPrice.priorObserved')} <time datetime={prior.observedAt}>{formatDateTime(data.locale, data.settings.timeZone, prior.observedAt)}</time>
      {/if}
    </p>
    {#if !prior}<p class="muted">{t(data.locale, 'catalogPrice.noPrevious')}</p>{/if}
    <form method="POST" action="?/monitor" class="filter-bar" data-catalog-monitor={monitorDue === null ? 'off' : 'on'}>
      <input type="hidden" name="model" value={model} />
      <button class="button button-secondary" type="submit" name="mode" value={monitorDue === null ? 'enable' : 'disable'}>
        {t(data.locale, monitorDue === null ? 'catalogPrice.enableMonitor' : 'catalogPrice.disableMonitor')}
      </button>
      {#if monitorDue !== null}
        <small class="muted">
          {t(data.locale, 'catalogPrice.monitorDue')}
          <time datetime={new Date(monitorDue).toISOString()}>{formatDateTime(data.locale, data.settings.timeZone, monitorDue)}</time>
        </small>
      {/if}
    </form>
    {#if monitorError}<p class="muted">{t(data.locale, 'catalogPrice.monitorFailed')}</p>{/if}
  </section>
{:else}
  <p class="panel" data-catalog-empty>{t(data.locale, 'catalogPrice.empty')}</p>
{/each}

<style>
  .price-cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
    gap: var(--space-4, 1rem);
  }

  dd {
    margin-inline-start: 0;
    overflow-wrap: anywhere;
  }

  .version, h2 {
    overflow-wrap: anywhere;
  }
</style>
