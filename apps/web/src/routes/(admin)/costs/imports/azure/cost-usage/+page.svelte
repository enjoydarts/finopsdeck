<script lang="ts">
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const archivePath = '/costs/imports/azure';
  const pickerPath = archivePath + '/cost-usage';
  const selectionHeading = 'azure-cost-usage-selection';
  const selectionHelp = 'azure-cost-usage-selection-help';
  const timeZone = 'UTC';

  let locale = $derived(data.locale);
  let checkedIds = $derived(data.selectedCandidates.map(({ id }) => id));
  let visibleIds = $derived(new Set(data.candidates.map(({ id }) => id)));
  let candidates = $derived([
    ...data.selectedCandidates.filter(({ id }) => !visibleIds.has(id)),
    ...data.candidates
  ]);
  let checkedBatches = $derived(candidates.filter(({ id }) => checkedIds.includes(id)));
  let monthFormatter = $derived(new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', timeZone }));

  function clearHref() {
    const query = new URLSearchParams();
    if (data.anchor) query.set('anchor', data.anchor);
    if (data.before) query.set('before', data.before);
    return pickerPath + (query.size ? '?' + query : '') + '#' + selectionHeading;
  }

  function scopeHref(id: string) {
    return pickerPath + '?' + new URLSearchParams({ anchor: id, batch: id }) + '#' + selectionHeading;
  }

  function sourceHref(id: string) {
    return archivePath + '?' + new URLSearchParams({ batch: id }) + '#azure-focus-original-files';
  }

  function maySelect(candidate: (typeof candidates)[number]) {
    return checkedIds.includes(candidate.id) || (checkedIds.length < data.maxBatches &&
      checkedBatches.every((selected) => selected.resourceId.toLowerCase() === candidate.resourceId.toLowerCase() &&
        selected.grain === candidate.grain &&
        selected.periodStart !== candidate.periodStart));
  }

  function select(id: string, checked: boolean) {
    checkedIds = checked ? [...checkedIds, id] : checkedIds.filter((selected) => selected !== id);
  }
</script>

<svelte:head>
  <title>{t(locale, 'azureNativeExport.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'azureNativeExport.title')}</h1>
    <p class="page-description">{t(locale, 'azureNativeExport.description')}</p>
  </div>
  <a class="button button-secondary" href={archivePath}>{t(locale, 'azureFocus.title')}</a>
</header>

<section class="panel" aria-labelledby={selectionHeading}>
  <header class="panel-heading">
    <div>
      <h2 id={selectionHeading}>{t(locale, 'azureNativeExport.choose')}</h2>
      <p id={selectionHelp}>{t(locale, 'azureNativeExport.rules')}</p>
      <p>{t(locale, 'azureNativeExport.cutoff')}</p>
    </div>
  </header>

  {#if data.unavailable}
    <p class="feedback feedback-error" role="alert">{t(locale, 'azureNativeExport.errorUnavailable')}</p>
  {/if}

  {#if data.anchorCandidate}
    <div class="action-row panel-actions">
      <p class="export-resource"><bdi>{data.anchorCandidate.resourceId}</bdi></p>
      <a class="button button-secondary" href={pickerPath}>{t(locale, 'azureNativeExport.allExports')}</a>
    </div>
  {:else if data.unavailable}
    <div class="action-row panel-actions">
      <a class="button button-secondary" href={pickerPath}>{t(locale, 'azureNativeExport.allExports')}</a>
    </div>
  {/if}

  <form method="GET" action={pickerPath} aria-describedby={selectionHelp} data-sveltekit-reload>
    {#if data.anchor}
      <input type="hidden" name="anchor" value={data.anchor} />
    {/if}
    {#if candidates.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby={selectionHeading} tabindex="0">
        <table>
          <thead>
            <tr>
              <th scope="col">{t(locale, 'focusInvoice.exportSelect')}</th>
              <th scope="col">{t(locale, 'azureFocus.period')}</th>
              <th scope="col">{t(locale, 'azureFocus.scope')}</th>
              <th scope="col">{t(locale, 'connectionPreview.grain')}</th>
              <th scope="col">{t(locale, 'azureFocus.submittedAt')} · {timeZone}</th>
              <th scope="col">{t(locale, 'azureFocus.rows')}</th>
              <th scope="col">{t(locale, 'azureFocus.originalFiles')}</th>
            </tr>
          </thead>
          <tbody>
            {#each candidates as candidate (candidate.id)}
              {@const month = candidate.periodStart.slice(0, 7)}
              {@const monthId = 'month-' + candidate.id}
              {@const scopeId = 'scope-' + candidate.id}
              {@const grainId = 'grain-' + candidate.id}
              {@const submittedId = 'submitted-' + candidate.id}
              <tr>
                <td>
                  <input type="checkbox" name="batch" value={candidate.id} checked={checkedIds.includes(candidate.id)}
                    disabled={!maySelect(candidate)} aria-labelledby={monthId + ' ' + scopeId + ' ' + grainId + ' ' + submittedId}
                    onchange={(event) => select(candidate.id, event.currentTarget.checked)} />
                </td>
                <th scope="row" id={monthId}>
                  <time datetime={month}>{monthFormatter.format(new Date(candidate.periodStart))}</time>
                </th>
                <td id={scopeId} class="export-resource">
                  {#if data.anchorCandidate}
                    <bdi>{candidate.resourceId}</bdi>
                  {:else}
                    <a href={scopeHref(candidate.id)}><bdi>{candidate.resourceId}</bdi></a>
                  {/if}
                </td>
                <td id={grainId}>
                  {t(locale, candidate.grain === 'Daily' ? 'scheduledReports.daily' : 'scheduledReports.monthly')}
                </td>
                <td id={submittedId}>
                  <time datetime={candidate.deliveredAt} title={candidate.deliveredAt}>
                    {formatDateTime(locale, timeZone, candidate.deliveredAt)}
                  </time>
                </td>
                <td>{formatNumber(locale, candidate.rowCount)}</td>
                <td>
                  <a href={sourceHref(candidate.id)} data-azure-cost-usage-evidence>{t(locale, 'azureFocus.originalFiles')}</a>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      <div class="action-row panel-actions">
        <button class="button button-primary" id="azure-cost-usage-download" type="submit"
          disabled={data.unavailable} formaction={pickerPath + '/export'}>
          {t(locale, 'focusInvoice.exportDownload')}
        </button>
        <a class="button button-secondary" href={clearHref()}>{t(locale, 'focusInvoice.exportClear')}</a>
        <p role="status">{t(locale, 'focusInvoice.exportCount', { count: formatNumber(locale, checkedIds.length) })}</p>
      </div>
    {:else if !data.unavailable}
      <p class="panel-note">{t(locale, 'azureNativeExport.empty')}</p>
    {/if}

    {#if data.previous !== null || data.next}
      <nav class="action-row panel-actions" aria-labelledby={selectionHeading}>
        {#if data.previous !== null}
          <button class="button button-secondary" id="azure-cost-usage-previous" type="submit"
            name={data.previous ? 'before' : undefined} value={data.previous}>
            {t(locale, 'projects.previous')}
          </button>
        {/if}
        {#if data.next}
          <button class="button button-secondary" id="azure-cost-usage-next" type="submit" name="before" value={data.next}>
            {t(locale, 'projects.next')}
          </button>
        {/if}
      </nav>
    {/if}
  </form>
</section>

<style>
  .export-resource {
    overflow-wrap: anywhere;
    min-width: 16rem;
    max-width: 34rem;
  }
</style>
