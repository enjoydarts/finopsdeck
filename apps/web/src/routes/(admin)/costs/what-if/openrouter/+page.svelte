<script lang="ts">
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const cases = [{ id: 'baseline', label: 'whatIf.baseline' }, { id: 'scenario', label: 'whatIf.scenario' }] as const;
  const usage = [
    { id: 'prompt', suffix: 'Prompt', label: 'catalogScenario.prompt', rate: 'catalogPrice.input' },
    { id: 'completion', suffix: 'Completion', label: 'catalogScenario.completion', rate: 'catalogPrice.output' }
  ] as const;
  const money = (value: string, signed = false) => formatNumber(data.locale, value, {
    style: 'currency', currency: 'USD', currencyDisplay: 'code', signDisplay: signed ? 'exceptZero' : 'auto', maximumFractionDigits: 100
  });
</script>

<svelte:head><title>{t(data.locale, 'catalogScenario.title')}</title></svelte:head>

<header class="page-heading">
  <div>
    <h1>{t(data.locale, 'catalogScenario.title')}</h1>
    <p>{t(data.locale, 'catalogScenario.scope')}</p>
  </div>
  <div class="action-row">
    <a class="button button-secondary" href="/costs/what-if">{t(data.locale, 'whatIf.title')}</a>
    <a class="button button-secondary" href="/costs/openrouter-prices">{t(data.locale, 'catalogPrice.title')}</a>
  </div>
</header>

{#if data.models.length}
  <section class="panel">
    <form method="POST" aria-label={t(data.locale, 'catalogScenario.title')}>
      <div class="comparison-grid">
        {#each cases as { id, label } (id)}
          <fieldset>
            <legend>{t(data.locale, label)}</legend>
            <label class="field">
              <span>{t(data.locale, 'catalogPrice.model')}</span>
              <select name={id + 'Model'} value={form?.input?.[id].model} required>
                <option value="">{t(data.locale, 'catalogScenario.chooseModel')}</option>
                {#each data.models as model (model)}<option value={model}>{model}</option>{/each}
              </select>
            </label>
            {#each usage as { id: dimension, suffix, label: quantityLabel } (dimension)}
              <label class="field">
                <span>{t(data.locale, quantityLabel)}</span>
                <input name={id + suffix} value={form?.input?.[id][dimension] ?? ''} inputmode="numeric" maxlength="30"
                  pattern={'0|[1-9][0-9]{0,29}'} required />
              </label>
            {/each}
          </fieldset>
        {/each}
      </div>
      <button class="button button-primary" type="submit">{t(data.locale, 'whatIf.calculate')}</button>
    </form>
    <FormFeedback locale={data.locale} feedback={form?.error ? { error: form.error } : null} />
  </section>
{:else}
  <p class="panel" data-catalog-scenario-empty>{t(data.locale, 'catalogScenario.empty')}</p>
{/if}

{#if form?.comparison && form.sources}
  {@const { comparison, sources } = form}
  <section class="panel" aria-labelledby="catalog-scenario-result">
    <h2 id="catalog-scenario-result">{t(data.locale, 'whatIf.results')}</h2>
    <div class="comparison-grid">
      {#each cases as { id, label } (id)}
        <div data-catalog-scenario-case={id}>
          <h3>{t(data.locale, label)}</h3>
          <p class="muted evidence">{sources[id].version} · <time datetime={sources[id].observedAt}>{formatDateTime(data.locale, data.settings.timeZone, sources[id].observedAt)}</time></p>
          <dl>
            {#each usage as { id: dimension, label: quantityLabel, rate } (dimension)}
              <dt>{t(data.locale, quantityLabel)}</dt>
              <dd>
                {money(comparison[id][dimension])}
                <small class="muted">· {t(data.locale, rate)} {money(sources[id][dimension])}</small>
              </dd>
            {/each}
            <dt>{t(data.locale, 'whatIf.monthlyTotal')}</dt>
            <dd data-catalog-scenario-total={comparison[id].total}>{money(comparison[id].total)}</dd>
          </dl>
        </div>
      {/each}
    </div>
    <p class="headline-value" data-catalog-scenario-difference={comparison.delta}>{t(data.locale, 'whatIf.delta')} {money(comparison.delta, true)}</p>
  </section>
{/if}

<style>
  .comparison-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr));
    gap: var(--space-4, 1rem);
  }

  fieldset {
    display: grid;
    min-width: 0;
    gap: var(--space-4, 1rem);
    margin: 0 0 var(--space-4, 1rem);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md, 0.5rem);
  }

  dd {
    margin-inline-start: 0;
  }

  .evidence, dd, .headline-value {
    overflow-wrap: anywhere;
  }
</style>
