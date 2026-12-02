<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { formatNumber, t, type Locale, type PlainMessageKey } from '$lib/i18n';
  import type { DashboardLayout, DashboardLayoutKind, DashboardWidgetId } from '$lib/dashboard-layout';
  import FormFeedback from './FormFeedback.svelte';

  let { layout, locale, kind, query, saved, feedback }: {
    layout: DashboardLayout;
    locale: Locale;
    kind: DashboardLayoutKind;
    query: string;
    saved: boolean;
    feedback: 'invalid' | 'conflict' | null;
  } = $props();

  const widgetLabels = {
    attention: 'dashboard.attentionTitle',
    financialSummary: 'dashboardLayout.financialSummary',
    monthOutlook: 'dashboardLayout.monthOutlook',
    budgets: 'dashboard.budgetProgress',
    resourceOutlook: 'dashboard.resourceOutlook',
    billingCycles: 'providerDashboard.billingCycleSpend',
    overviewFacts: 'dashboardLayout.overviewFacts',
    trendAndSources: 'dashboardLayout.trendAndSources',
    observations: 'dashboard.metrics',
    connectionHealth: 'dashboard.connectionHealth',
    providerSpend: 'dashboardLayout.providerSpend',
    resourceSpend: 'providerDashboard.resourceSpend',
    providerCharts: 'providerDashboard.metricCharts',
  } satisfies Record<DashboardWidgetId, PlainMessageKey>;

  let draft = $derived({ widgets: layout.widgets, announcement: '' });
  let mounted = $state(false);
  let open = $derived(saved || !!feedback);
  let instructionsId = $derived(kind + '-dashboard-layout-instructions');
  let formFeedback = $derived(feedback
    ? { error: feedback === 'conflict' ? 'dashboardLayout.conflict' : 'dashboardLayout.invalid' }
    : saved ? { success: 'dashboardLayout.saved' } : null);

  onMount(() => { mounted = true; });

  function setVisibility(id: DashboardWidgetId, visible: boolean) {
    draft = {
      ...draft,
      widgets: draft.widgets.map(widget => widget.id === id ? { ...widget, visible } : widget),
    };
  }

  async function moveWidget(index: number, direction: -1 | 1, button: HTMLButtonElement) {
    const position = index + direction;
    if (position < 0 || position >= draft.widgets.length) return;

    const widgets = [...draft.widgets];
    const widget = widgets[index];
    widgets[index] = widgets[position];
    widgets[position] = widget;
    draft = {
      widgets,
      announcement: t(locale, 'dashboardLayout.moved', {
        widget: t(locale, widgetLabels[widget.id]),
        position: formatNumber(locale, position + 1),
        total: formatNumber(locale, widgets.length),
      }),
    };
    await tick();
    button.focus();
  }
</script>

<details id="dashboard-layout-editor" class="disclosure" bind:open>
  <summary>{t(locale, 'dashboardLayout.title')}</summary>
  <form class="disclosure-body layout-form" method="POST" action={'?/saveLayout' + (query ? '&' + query : '')}
    aria-label={t(locale, 'dashboardLayout.title')} aria-describedby={instructionsId} data-dashboard-layout>
    <FormFeedback {locale} feedback={formFeedback} />
    <p id={instructionsId}>
      {t(locale, 'dashboardLayout.instructions')}
      {#if mounted}
        {t(locale, 'dashboardLayout.reorderInstructions')}
      {/if}
    </p>
    <input type="hidden" name="revision" value={layout.revision} />
    <ol class="layout-rows" role="list">
      {#each draft.widgets as widget, index (widget.id)}
        {@const label = t(locale, widgetLabels[widget.id])}
        <li data-layout-row={widget.id}>
          <input type="hidden" name="widget" value={widget.id} />
          <label>
            <input type="checkbox" name="visible" value={widget.id} checked={widget.visible}
              onchange={(event) => setVisibility(widget.id, event.currentTarget.checked)} />
            <span>{label}</span>
          </label>
          {#if mounted}
            <div class="move-buttons">
              <button class="button button-secondary" type="button" aria-disabled={index === 0}
                aria-label={t(locale, 'dashboardLayout.moveUp', { widget: label })}
                onclick={(event) => moveWidget(index, -1, event.currentTarget)} data-layout-up>
                <span aria-hidden="true">↑</span>
              </button>
              <button class="button button-secondary" type="button" aria-disabled={index === draft.widgets.length - 1}
                aria-label={t(locale, 'dashboardLayout.moveDown', { widget: label })}
                onclick={(event) => moveWidget(index, 1, event.currentTarget)} data-layout-down>
                <span aria-hidden="true">↓</span>
              </button>
            </div>
          {/if}
        </li>
      {/each}
    </ol>
    <p class="visually-hidden" role="status" aria-atomic="true">{draft.announcement}</p>
    <div class="inline-actions">
      <button class="button button-primary" type="submit" name="intent" value="save">{t(locale, 'common.save')}</button>
      <button class="button button-secondary" type="submit" name="intent" value="reset">{t(locale, 'dashboardLayout.reset')}</button>
    </div>
  </form>
</details>

<style>
  details,
  summary {
    inline-size: fit-content;
    max-inline-size: 100%;
  }

  details {
    scroll-margin-block-start: calc(var(--topbar-height, 56px) + 1rem);
  }

  .layout-form {
    gap: 0.75rem;
    inline-size: 42rem;
    max-inline-size: 100%;
  }

  .layout-rows {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .layout-rows li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.25rem 0.55rem;
    padding-block: 0.35rem;
    border-block-end: 1px solid var(--border);
    color: var(--text);
  }

  .layout-rows label {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    min-block-size: 44px;
    overflow-wrap: anywhere;
    cursor: pointer;
  }

  .layout-rows input[type='checkbox'] {
    flex-shrink: 0;
    margin: 0;
    accent-color: var(--primary);
  }

  .move-buttons {
    display: flex;
    gap: 0.25rem;
  }

  .move-buttons button {
    min-inline-size: 44px;
    font-size: 1rem;
  }

  .move-buttons button[aria-disabled='true'] {
    opacity: 0.55;
    cursor: default;
  }
</style>
