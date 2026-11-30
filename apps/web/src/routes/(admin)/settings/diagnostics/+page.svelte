<script lang="ts">
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let queue = $derived(data.diagnostics.queue);
  let collection = $derived(data.diagnostics.collection);
</script>

<svelte:head>
  <title>{t(locale, 'diagnostics.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/settings">{t(locale, 'settings.title')}</a>
    <h1>{t(locale, 'diagnostics.title')}</h1>
  </div>
</header>

<FormFeedback {locale} feedback={form} />

{#snippet timestamp(value: string | null)}
  {#if value}
    <time datetime={value}>{formatDateTime(locale, timeZone, value)}</time>
  {:else}
    {t(locale, 'common.emptyValue')}
  {/if}
{/snippet}

<section class="panel form-panel" aria-labelledby="queue-budget">
  <h2 id="queue-budget">{t(locale, 'diagnostics.queueBudget')}</h2>
  <p class="page-description" id="queue-budget-policy">{t(locale, 'diagnostics.policy')}</p>
  {#if queue.budgetExhausted}
    <p class="panel-note" role="status">{t(locale, 'diagnostics.budgetExhausted')}</p>
  {/if}
  <dl class="data-facts">
    <div>
      <dt>{t(locale, 'diagnostics.operationsReserved')}</dt>
      <dd>{formatNumber(locale, queue.reservedOperations)} / {formatNumber(locale, queue.dailyLimit)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'diagnostics.operationsPerCollection')}</dt>
      <dd>{formatNumber(locale, queue.perCollection)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'diagnostics.resetsAt')}</dt>
      <dd>{@render timestamp(queue.resetsAt)}</dd>
    </div>
  </dl>
  <form class="stack-form" method="POST" action="?/save">
    <input type="hidden" name="revision" value={queue.revision} />
    <label class="field">
      <span>{t(locale, 'diagnostics.dailyLimit')}</span>
      <input type="number" name="dailyLimit" value={queue.dailyLimit} min="0" max={queue.maximumDailyLimit}
        step="1" inputmode="numeric" aria-describedby="queue-budget-policy" required />
    </label>
    <div><button class="button button-primary" type="submit">{t(locale, 'common.save')}</button></div>
  </form>
</section>

<section class="panel panel-detail" aria-labelledby="collection-diagnostics">
  <header class="panel-heading">
    <h2 id="collection-diagnostics">{t(locale, 'diagnostics.collection')}</h2>
  </header>
  <dl class="data-facts">
    <div>
      <dt>{t(locale, 'diagnostics.due')}</dt>
      <dd>{formatNumber(locale, collection.due)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'diagnostics.inFlight')}</dt>
      <dd>{formatNumber(locale, collection.inFlight)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'diagnostics.paused')}</dt>
      <dd>{formatNumber(locale, collection.paused)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'diagnostics.oldestDueAt')}</dt>
      <dd>{@render timestamp(collection.oldestDueAt)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'diagnostics.nextScheduledAt')}</dt>
      <dd>{@render timestamp(collection.nextScheduledAt)}</dd>
    </div>
    <div>
      <dt>{t(locale, 'connections.lastObservation')}</dt>
      <dd>{@render timestamp(collection.lastCollectedAt)}</dd>
    </div>
  </dl>
</section>
