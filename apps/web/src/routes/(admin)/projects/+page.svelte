<script lang="ts">
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { measurementCoverage, measurementKey, measurementSource, metricName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let reportQuery = $derived(new URLSearchParams({ from: data.from, to: data.to, page: String(data.page) }).toString());
  let repeatedLabels = $derived.by(() => {
    const seen = new Map<string, string>();
    const repeated = new Set<string>();
    const reportConnections = data.costs.map(({ point }) => ({ id: point.connectionId, label: point.connectionLabel }));
    for (const { id, label } of [...data.connections, ...reportConnections]) {
      if (seen.has(label) && seen.get(label) !== id) repeated.add(label);
      seen.set(label, id);
    }
    return repeated;
  });
  function historyPage(page: number) {
    return '/projects?' + new URLSearchParams({ from: data.from, to: data.to, page: String(page) }) + '#attributed-costs';
  }

  function amount(currency: string, value: string) {
    // Intl supports up to 100 fractional digits. Preserve longer provider decimals in full.
    const digits = value.split('.')[1]?.length ?? 0;
    return digits > 100 ? currency + ' ' + value : formatNumber(locale, value, {
      style: 'currency', currency, maximumFractionDigits: Math.max(3, digits)
    });
  }
</script>

<svelte:head>
  <title>{t(locale, 'projects.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'projects.title')}</h1>
    <p class="page-description">{t(locale, 'projects.description')}</p>
  </div>
</header>

<FormFeedback {locale} feedback={form} />

<div class="split-grid">
  <section class="panel form-panel" aria-labelledby="project-list">
    <h2 id="project-list">{t(locale, 'projects.title')}</h2>
    <form method="POST" action={'?/create&' + reportQuery} class="stack-form">
      <label class="field">
        <span>{t(locale, 'projects.name')}</span>
        <input id="project-name" name="name" maxlength="80" required />
      </label>
      <div><button type="submit" class="button button-primary">{t(locale, 'projects.add')}</button></div>
    </form>
    {#if data.projects.length}
      <ul class="record-list mt-4">
        {#each data.projects as project (project.id)}
          <li><span class="record-name">{project.name}</span></li>
        {/each}
      </ul>
    {:else}
      <p class="page-description">{t(locale, 'projects.empty')}</p>
    {/if}
  </section>

  <section class="panel form-panel" aria-labelledby="projects-allocation-rules">
    <h2 id="projects-allocation-rules">{t(locale, 'projects.allocations')}</h2>
    {#if data.connections.length && data.projects.length}
      <form method="POST" action={'?/assign&' + reportQuery} class="stack-form">
        <label class="field">
          <span>{t(locale, 'common.connection')}</span>
          <select id="allocation-connection" name="connectionId" required>
            {#each data.connections as connection (connection.id)}
              <option value={connection.id}>{connection.label}{repeatedLabels.has(connection.label) ? ' · ' + connection.id : ''}</option>
            {/each}
          </select>
        </label>
        <label class="field">
          <span>{t(locale, 'projects.project')}</span>
          <select name="projectId" required>
            {#each data.projects as project (project.id)}
              <option value={project.id}>{project.name}</option>
            {/each}
          </select>
        </label>
        <label class="field">
          <span>{t(locale, 'projects.weight')}</span>
          <input name="weightBps" type="number" min="1" max="10000" step="1" required aria-describedby="allocation-help" />
          <small id="allocation-help">{t(locale, 'projects.assignHelp')}</small>
        </label>
        <div><button type="submit" class="button button-secondary">{t(locale, 'projects.assign')}</button></div>
      </form>
    {:else}
      <p class="page-description">{t(locale, data.projects.length ? 'projects.noConnections' : 'projects.empty')}</p>
    {/if}
    {#if data.allocations.length}
      <ul class="record-list mt-4">
        {#each data.allocations as rule (rule.connectionId + ':' + rule.projectId)}
          <li>
            <div>
              <span class="record-name">{rule.projectName}</span>
              <p class="table-secondary">{rule.connectionLabel}{repeatedLabels.has(rule.connectionLabel) ? ' · ' + rule.connectionId : ''} ·
                {formatNumber(locale, rule.weightBps / 10000, { style: 'percent', maximumFractionDigits: 2 })}
              </p>
            </div>
            <form method="POST" action={'?/removeAssignment&' + reportQuery}>
              <input type="hidden" name="connectionId" value={rule.connectionId} />
              <input type="hidden" name="projectId" value={rule.projectId} />
              <button type="submit" class="button button-compact button-secondary">
                {t(locale, 'projects.removeAssignment')}
              </button>
            </form>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</div>

<section class="panel" aria-labelledby="attributed-costs">
  <header class="panel-heading">
    <div>
      <h2 id="attributed-costs">{t(locale, 'projects.attributedCosts')}</h2>
      <p>{t(locale, 'projects.historySummary')}</p>
      <details class="allocation-help">
        <summary>{t(locale, 'common.details')}</summary>
        <p>{t(locale, 'projects.historyCutoff')}</p>
      </details>
    </div>
  </header>
  {#if !data.allocations.length}
    <div class="allocation-notice">
      <p>{t(locale, 'projects.noAssignments')}</p>
      {#if !data.projects.length}
        <a class="button button-secondary" href="#project-name">{t(locale, 'projects.add')}</a>
      {:else if !data.connections.length}
        <a class="button button-secondary" href="/providers">{t(locale, 'connections.add')}</a>
      {:else}
        <a class="button button-secondary" href="#allocation-connection">{t(locale, 'projects.manageAllocations')}</a>
      {/if}
    </div>
  {/if}
  <form class="filter-bar" action="/projects#attributed-costs" method="GET" aria-label={t(locale, 'common.filters')}>
    <label class="field">
      <span>{t(locale, 'common.from')}</span>
      <input type="date" name="from" value={data.from} required />
    </label>
    <label class="field">
      <span>{t(locale, 'common.to')}</span>
      <input type="date" name="to" value={data.to} required />
    </label>
    <button class="button button-secondary" type="submit">{t(locale, 'common.apply')}</button>
  </form>
  {#if data.invalidRange}
    <p class="panel-empty" role="alert">{t(locale, 'projects.invalidRange')}</p>
  {:else if data.costs.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="attributed-costs" tabindex="0">
      <table aria-labelledby="attributed-costs">
        <thead>
          <tr>
            <th scope="col">{t(locale, 'common.connection')}</th>
            <th scope="col">{t(locale, 'metric.resource')}</th>
            <th scope="col">{t(locale, 'common.period')}</th>
            <th scope="col">{t(locale, 'projects.attributedAt')}</th>
            <th scope="col">{t(locale, 'projects.originalCost')}</th>
            <th scope="col">{t(locale, 'projects.share')}</th>
            <th scope="col">{t(locale, 'projects.unassigned')}</th>
          </tr>
        </thead>
        <tbody>
          {#each data.costs as row (measurementKey(row.point))}
            <tr>
              <th scope="row">
                <a href={'/connections/' + encodeURIComponent(row.point.connectionId)}>{row.point.connectionLabel}</a>
                <span class="table-secondary">{metricName(locale, row.point)}</span>
                {#if repeatedLabels.has(row.point.connectionLabel)}<span class="table-secondary">{row.point.connectionId}</span>{/if}
              </th>
              <td>
                <span>{row.point.resourceName || row.point.resourceId || measurementCoverage(locale, row.point.coverage)}</span>
                {#if row.point.resourceName && row.point.resourceName !== row.point.resourceId}
                  <span class="table-secondary">{row.point.resourceId}</span>
                {/if}
                <span class="table-secondary">{measurementCoverage(locale, row.point.coverage)} · {measurementSource(locale, row.point.source)}</span>
              </td>
              <td class="cell-period">
                {#if row.point.periodStart}
                  <span>{t(locale, 'common.from')}</span>
                  <time datetime={row.point.periodStart}>{formatDateTime(locale, timeZone, row.point.periodStart)}</time>
                {/if}
                {#if row.point.periodEnd}
                  <span>{t(locale, 'common.to')}</span>
                  <time datetime={row.point.periodEnd}>{formatDateTime(locale, timeZone, row.point.periodEnd)}</time>
                {/if}
                {#if !row.point.periodStart && !row.point.periodEnd}
                  {t(locale, 'metric.periodUnknown')}
                {/if}
              </td>
              <td>
                <time datetime={row.point.cutoff}>{formatDateTime(locale, timeZone, row.point.cutoff)}</time>
              </td>
              <td class="numeric-value">
                {amount(row.unallocated.currency, row.point.value)}
                <small class="table-secondary">{row.unallocated.currency}</small>
              </td>
              <td>
                {#if row.projects.length}
                  <ul class="list-none p-0">
                    {#each row.projects as share (share.projectId)}
                      <li>{share.projectName} ·
                        <span class="numeric-value">{amount(share.currency, share.amount)}</span>
                      </li>
                    {/each}
                  </ul>
                {:else}
                  {t(locale, 'projects.noRuleAtCutoff')}
                {/if}
              </td>
              <td class="numeric-value">{amount(row.unallocated.currency, row.unallocated.amount)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'costs.empty')}</p>
  {/if}
  {#if !data.invalidRange && (data.page > 1 || data.hasNext)}
    <nav class="filter-bar" aria-label={t(locale, 'projects.attributedCosts')}>
      {#if data.page > 1}
        <a class="button button-secondary" href={historyPage(data.page - 1)}>{t(locale, 'projects.previous')}</a>
      {/if}
      {#if data.hasNext}
        <a class="button button-secondary" href={historyPage(data.page + 1)}>{t(locale, 'projects.next')}</a>
      {/if}
    </nav>
  {/if}
</section>

<style>
  .allocation-help { margin-block-start: .45rem; font-size: .85rem; }
  .allocation-help summary { cursor: pointer; }
  .allocation-help p { white-space: normal; }
  .allocation-notice { display: flex; flex-wrap: wrap; align-items: center; gap: .7rem; padding: .8rem 1rem; background: var(--surface-muted); }
</style>
