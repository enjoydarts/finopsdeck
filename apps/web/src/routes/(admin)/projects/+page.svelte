<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { measurementKey, metricName } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let projectNames = $derived(Object.fromEntries(data.projects.map(({ id, name }) => [id, name])));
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
    <form method="POST" action="?/create" class="stack-form">
      <label class="field">
        <span>{t(locale, 'projects.name')}</span>
        <input name="name" maxlength="80" required />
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
      <form method="POST" action="?/assign" class="stack-form">
        <label class="field">
          <span>{t(locale, 'common.connection')}</span>
          <select name="connectionId" required>
            {#each data.connections as connection (connection.id)}
              <option value={connection.id}>{connection.label}</option>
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
              <p class="table-secondary">{rule.connectionLabel} ·
                {formatNumber(locale, rule.weightBps / 10000, { style: 'percent', maximumFractionDigits: 2 })}
              </p>
            </div>
            <form method="POST" action="?/removeAssignment">
              <input type="hidden" name="connectionId" value={rule.connectionId} />
              <input type="hidden" name="projectId" value={rule.projectId} />
              <button type="submit" class="button button-compact button-secondary">
                {t(locale, 'projects.removeAssignment')}
              </button>
            </form>
          </li>
        {/each}
      </ul>
    {:else if data.connections.length && data.projects.length}
      <p class="page-description">{t(locale, 'projects.noAssignments')}</p>
    {/if}
  </section>
</div>

<section class="panel" aria-labelledby="attributed-costs">
  <header class="panel-heading">
    <div>
      <h2 id="attributed-costs">{t(locale, 'projects.attributedCosts')}</h2>
      <p>{t(locale, 'projects.currentOnly')}</p>
    </div>
  </header>
  {#if data.costs.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="attributed-costs" tabindex="0">
      <table aria-labelledby="attributed-costs">
        <thead>
          <tr>
            <th scope="col">{t(locale, 'common.connection')}</th>
            <th scope="col">{t(locale, 'common.period')}</th>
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
                <span class="table-secondary">{row.point.resourceId}</span>
              </th>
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
                  {t(locale, 'common.emptyValue')}
                {/if}
              </td>
              <td class="numeric-value">
                {formatMoney(locale, row.unallocated.currency, row.point.value)}
                <small class="table-secondary">{row.unallocated.currency}</small>
              </td>
              <td>
                {#if row.projects.length}
                  <ul class="list-none p-0">
                    {#each row.projects as share (share.projectId)}
                      <li>{projectNames[share.projectId] ?? t(locale, 'common.unknown')} ·
                        <span class="numeric-value">{formatMoney(locale, share.currency, share.amount)}</span>
                      </li>
                    {/each}
                  </ul>
                {:else}
                  {t(locale, 'common.emptyValue')}
                {/if}
              </td>
              <td class="numeric-value">{formatMoney(locale, row.unallocated.currency, row.unallocated.amount)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'projects.noCosts')}</p>
  {/if}
</section>
