<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatDateTime, formatNumber, formatQuantity, t } from '$lib/i18n';
  import AzureFocusMonthComparison from './AzureFocusMonthComparison.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const importsPath = '/costs/imports';
  const azurePath = importsPath + '/azure';
  const costUsagePath = azurePath + '/cost-usage';
  const batchHeading = 'azure-focus-batch';
  const comparisonHeading = 'azure-focus-month-comparison';
  const previewHeading = 'azure-focus-preview';
  const historyHeading = 'azure-focus-history';
  const reportingTimeZone = 'UTC';
  type Detail = NonNullable<PageProps['data']['batch']>;
  type Batch = Detail['batch'];
  type Preview = NonNullable<NonNullable<PageProps['form']>['preview']>;
  type Amounts = Pick<Preview['rows'][number], 'currency' | 'billed' | 'effective' | 'contracted' | 'list'>;
  const costColumns = [
    ['billed', 'azureFocus.billed'],
    ['effective', 'providerDashboard.effective'],
    ['contracted', 'providerDashboard.contracted'],
    ['list', 'providerDashboard.list']
  ] as const;
  const errors = {
    badFile: 'azureFocus.errorBadFile',
    limit: 'azureFocus.issueLimit',
    unchanged: 'focusInvoice.errorUnchanged',
    older: 'focusInvoice.errorOlder',
    conflict: 'azureFocus.errorConflict',
    expired: 'azureFocus.errorExpired',
    undone: 'invoiceImport.errorUndone',
    missing: 'invoiceImport.errorMissing'
  } as const;
  const issues = {
    manifest: 'azureFocus.issueManifest',
    version: 'azureFocus.issueVersion',
    scope: 'azureFocus.issueScope',
    parts: 'azureFocus.issueParts',
    bytes: 'azureFocus.issueBytes',
    rows: 'azureFocus.issueRows',
    header: 'focusInvoice.issueHeader',
    value: 'invoiceImport.issueValue',
    limit: 'azureFocus.issueLimit'
  } as const;

  let locale = $derived(data.locale);
  let selectedId = $derived(data.batch?.batch.id ?? null);

  function selectionQuery(batch: string | null, before: string | null, page = 1) {
    const query = new URLSearchParams();
    if (batch) query.set('batch', batch);
    if (before) query.set('before', before);
    if (page > 1) query.set('page', String(page));
    return query;
  }

  function selectionHref(batch: string | null, before: string | null, section: string, page = 1,
    compare = data.comparisonOpen && batch === selectedId) {
    const query = selectionQuery(batch, before, page);
    if (compare) query.set('compare', '1');
    return azurePath + (query.size ? '?' + query : '') + '#' + section;
  }

  function actionHref(action: 'preview' | 'confirm' | 'undo') {
    const query = selectionQuery(selectedId, data.history.before);
    return '?/' + action + (query.size ? '&' + query : '');
  }

  function batchStatus(batch: Batch) {
    if (batch.undoneAt) return 'invoiceImport.undone';
    return batch.active ? 'focusInvoice.active' : 'focusInvoice.superseded';
  }

  function partHref(exportPath: string, part: Detail['parts'][number]) {
    return exportPath + '?part=' + encodeURIComponent(part.name) + (part.csvSafe ? '' : '&format=text');
  }
</script>

<svelte:head>
  <title>{t(locale, 'azureFocus.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'azureFocus.title')}</h1>
    <p class="page-description">{t(locale, 'azureFocus.description')}</p>
  </div>
  <div class="header-actions">
    {#if data.canConsolidate}
      <a class="button button-secondary" href={costUsagePath} data-azure-cost-usage>{t(locale, 'azureNativeExport.title')}</a>
    {/if}
    <a class="button button-secondary" href={importsPath}>{t(locale, 'invoiceImport.title')}</a>
  </div>
</header>

{#if form?.fileError}
  <p class="feedback feedback-error" role="alert">{t(locale, errors[form.fileError])}</p>
{/if}

<section class="panel" aria-labelledby="azure-focus-upload">
  <header class="panel-heading">
    <div>
      <h2 id="azure-focus-upload">{t(locale, 'azureFocus.upload')}</h2>
      <p id="azure-focus-limits">{t(locale, 'azureFocus.limits', {
        manifest: formatQuantity(locale, data.limits.manifestBytes, 'bytes'),
        parts: formatNumber(locale, data.limits.parts),
        size: formatQuantity(locale, data.limits.bytes, 'bytes'),
        rows: formatNumber(locale, data.limits.rows),
        columns: formatNumber(locale, data.limits.columns)
      })}</p>
    </div>
  </header>
  <div class="upload-grid">
    <form class="stack-form" method="POST" enctype="multipart/form-data" action={actionHref('preview')}>
      {#if form?.fileIssues?.length}
        <ul class="feedback feedback-error file-issues" role="alert">
          {#each form.fileIssues as issue (issue)}
            <li>
              {#if issue.file}<bdi>{issue.file}</bdi> · {/if}
              {#if issue.row != null}
                <strong>{t(locale, 'invoiceImport.issueRow', { row: formatNumber(locale, issue.row) })}</strong> ·
              {/if}
              {#if issue.column}<code>{issue.column}</code> · {/if}
              {t(locale, issues[issue.code])}
            </li>
          {/each}
        </ul>
      {/if}
      <label class="field">
        <span>{t(locale, 'azureFocus.manifest')}</span>
        <input type="file" name="manifest" accept=".json,application/json" aria-describedby="azure-focus-limits" required />
      </label>
      <label class="field">
        <span>{t(locale, 'azureFocus.partitions')}</span>
        <input type="file" name="files" accept=".csv,text/csv" aria-describedby="azure-focus-limits" multiple required />
      </label>
      <label class="snapshot-check">
        <input type="checkbox" name="complete" value="on" required />
        <span>{t(locale, 'azureFocus.complete')}</span>
      </label>
      <div><button class="button button-primary" type="submit">{t(locale, 'azureFocus.preview')}</button></div>
    </form>
    <div class="scope-help">
      <h3>{t(locale, 'azureFocus.prepare')}</h3>
      <ol>
        <li>{t(locale, 'azureFocus.prepareScope')}</li>
        <li>{t(locale, 'azureFocus.prepareFormat')}</li>
        <li>{t(locale, 'azureFocus.prepareFiles')}</li>
      </ol>
      <p>{t(locale, 'azureFocus.credentials')}</p>
      <a href="https://learn.microsoft.com/azure/cost-management-billing/costs/tutorial-improved-exports">
        {t(locale, 'common.docs')}
      </a>
    </div>
  </div>
</section>

{#if form?.preview}
  {@const preview = form.preview}
  <section class="panel" aria-labelledby={previewHeading} data-azure-focus-preview>
    <header class="panel-heading"><h2 id={previewHeading}>{t(locale, 'invoiceImport.previewTitle')}</h2></header>
    {@render scopeFacts(preview.scope, preview.runId, preview.deliveredAt, preview.rowCount)}
    {#if preview.previous}
      <p class="panel-note">
        <strong>{t(locale, 'azureFocus.previous')}</strong> ·
        <a href={selectionHref(preview.previous.id, data.history.before, batchHeading)}>
          {@render utc(preview.previous.deliveredAt)}
        </a> ·
        {t(locale, 'azureFocus.rowCount', { rows: formatNumber(locale, preview.previous.rowCount) })}
      </p>
    {/if}
    {@render detailRows(preview, previewHeading, preview.rowCount)}
    <div class="source-files" id="azure-focus-original-files">
      <h3>{t(locale, 'azureFocus.partitions')}</h3>
      <ul>
        {#each preview.parts as part (part.name)}
          <li><bdi>{part.name}</bdi></li>
        {/each}
      </ul>
    </div>
    {#if preview.parts.some((part) => !part.csvSafe)}
      <p class="panel-note">{t(locale, 'azureFocus.unsafeCsv')}</p>
    {/if}
    <form class="panel-actions" method="POST" action={actionHref('confirm')}>
      <input type="hidden" name="preview" value={preview.token} />
      <button class="button button-primary" type="submit">{t(locale, 'invoiceImport.confirm')}</button>
    </form>
  </section>
{/if}

<section class="panel" aria-labelledby={historyHeading}>
  <header class="panel-heading"><h2 id={historyHeading}>{t(locale, 'invoiceImport.history')}</h2></header>
  {#if data.history.items.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={historyHeading} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'focusInvoice.importedAt')}</th>
          <th scope="col">{t(locale, 'azureFocus.scope')}</th>
          <th scope="col">{t(locale, 'azureFocus.period')}</th>
          <th scope="col">{t(locale, 'azureFocus.submittedAt')} · {reportingTimeZone}</th>
          <th scope="col">{t(locale, 'azureFocus.rows')}</th>
          <th scope="col">{t(locale, 'common.status')}</th>
        </tr></thead>
        <tbody>
          {#each data.history.items as batch (batch.id)}
            <tr>
              <th scope="row">
                <a href={selectionHref(batch.id, data.history.before, batchHeading)}
                  aria-current={batch.id === selectedId ? 'true' : undefined}>
                  {@render utc(batch.createdAt)}
                </a>
              </th>
              <td class="resource-cell"><bdi>{batch.resourceId}</bdi></td>
              <td>{@render utc(batch.periodStart)} – {@render utc(batch.periodEnd)}</td>
              <td>{@render utc(batch.deliveredAt)}</td>
              <td>{formatNumber(locale, batch.rowCount)}</td>
              <td>{t(locale, batchStatus(batch))}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'azureFocus.emptyHistory')}</p>
  {/if}
  {#if data.history.before || data.history.next}
    <nav class="action-row panel-actions" aria-labelledby={historyHeading}>
      {#if data.history.before}
        <a class="button button-secondary" href={selectionHref(selectedId, null, historyHeading, data.batch?.page)}>
          {t(locale, 'invoiceImport.recent')}
        </a>
      {/if}
      {#if data.history.next}
        <a class="button button-secondary" href={selectionHref(selectedId, data.history.next, historyHeading, data.batch?.page)}>
          {t(locale, 'invoiceImport.older')}
        </a>
      {/if}
    </nav>
  {/if}
</section>

{#if data.batch}
  {@const detail = data.batch}
  {@const batch = detail.batch}
  {@const exportPath = azurePath + '/' + batch.id + '/export'}
  <section class="panel" aria-labelledby={batchHeading}>
    <header class="panel-heading">
      <div>
        <h2 id={batchHeading}>{t(locale, 'invoiceImport.batch')}</h2>
        <p>{t(locale, batchStatus(batch))} · {@render utc(batch.createdAt)}</p>
      </div>
    </header>
    {@render scopeFacts(batch, batch.runId, batch.deliveredAt, batch.rowCount)}
    {#if batch.undoneAt}
      <p class="panel-note" role="status">{t(locale, 'invoiceImport.undoneAt', { date: batch.undoneAt })}</p>
    {:else}
      {#if batch.active}
        {@const previous = data.monthComparison?.previous}
        <AzureFocusMonthComparison {locale} {costColumns} id={comparisonHeading} open={data.comparisonOpen}
          comparison={data.monthComparison}
          toggleHref={selectionHref(batch.id, data.history.before,
            data.comparisonOpen ? batchHeading : comparisonHeading, detail.page, !data.comparisonOpen)}
          previousHref={previous ? selectionHref(previous.id, data.history.before, batchHeading, 1, false) : null} />
        {#if data.canConsolidate}
          <div class="action-row panel-actions">
            <a class="button button-secondary"
              href={costUsagePath + '?' + new URLSearchParams({ anchor: batch.id, batch: batch.id })}>
              {t(locale, 'azureNativeExport.title')}
            </a>
          </div>
        {/if}
      {/if}
      {@render detailRows(detail, batchHeading)}
      {#if detail.totalPages > 1}
        <nav class="action-row panel-actions" aria-labelledby="azure-focus-row-pages">
          <p id="azure-focus-row-pages">{t(locale, 'providerDashboard.pageStatus', {
            page: formatNumber(locale, detail.page), pages: formatNumber(locale, detail.totalPages)
          })}</p>
          {#if detail.page > 1}
            <a class="button button-secondary"
              href={selectionHref(batch.id, data.history.before, batchHeading, detail.page - 1)}>
              {t(locale, 'projects.previous')}
            </a>
          {/if}
          {#if detail.page < detail.totalPages}
            <a class="button button-secondary"
              href={selectionHref(batch.id, data.history.before, batchHeading, detail.page + 1)}>
              {t(locale, 'projects.next')}
            </a>
          {/if}
        </nav>
      {/if}
      <div class="source-files" id="azure-focus-original-files">
        <h3>{t(locale, 'azureFocus.originalFiles')}</h3>
        <ul>
          <li><a href={exportPath} download>{t(locale, 'azureFocus.manifest')}</a></li>
          {#each detail.parts as part (part.name)}
            <li>
              <a href={partHref(exportPath, part)} download>
                <bdi>{part.name}</bdi>
                {#if !part.csvSafe} · {t(locale, 'azureFocus.asText')}{/if}
              </a>
            </li>
          {/each}
        </ul>
      </div>
      {#if detail.parts.some((part) => !part.csvSafe)}
        <p class="panel-note">{t(locale, 'azureFocus.unsafeCsv')}</p>
      {/if}
      <form class="panel-actions undo" method="POST" action={actionHref('undo')}>
        <input type="hidden" name="batchId" value={batch.id} />
        <p id="azure-focus-undo-help">{t(locale, batch.active
          ? 'azureFocus.undoActiveHelp'
          : 'azureFocus.undoSupersededHelp')}</p>
        <button class="button button-danger" type="submit" aria-describedby="azure-focus-undo-help">
          {t(locale, 'invoiceImport.undo')}
        </button>
      </form>
    {/if}
  </section>
{/if}

{#snippet utc(value: string)}
  <time datetime={value} title={value}>{formatDateTime(locale, reportingTimeZone, value)}</time>
{/snippet}

{#snippet scopeFacts(scope: Preview['scope'], runId: string, deliveredAt: string, rowCount: number)}
  <dl class="overview-facts">
    <div><dt>{t(locale, 'azureFocus.scope')}</dt><dd><bdi>{scope.resourceId}</bdi></dd></div>
    <div><dt>{t(locale, 'azureFocus.period')}</dt><dd>{@render utc(scope.periodStart)} – {@render utc(scope.periodEnd)}</dd></div>
    <div><dt>{t(locale, 'azureFocus.runId')}</dt><dd><bdi>{runId}</bdi></dd></div>
    <div><dt>{t(locale, 'azureFocus.submittedAt')} · {reportingTimeZone}</dt><dd>{@render utc(deliveredAt)}</dd></div>
    <div><dt>{t(locale, 'azureFocus.rows')}</dt><dd>{formatNumber(locale, rowCount)}</dd></div>
  </dl>
{/snippet}

{#snippet costHeaders()}
  {#each costColumns as [field, label] (field)}
    <th scope="col">{t(locale, label)}</th>
  {/each}
{/snippet}

{#snippet costCells(amounts: Amounts)}
  {#each costColumns as [field] (field)}
    {@const value = amounts[field]}
    <td class="amount">
      {value === null ? t(locale, 'common.emptyValue') : formatAlertValue(locale, value, amounts.currency, 'money')}
    </td>
  {/each}
{/snippet}

{#snippet detailRows(result: Detail | Preview, heading: string, previewCount?: number)}
  <h3 class="detail-heading" id={heading + '-totals'}>{t(locale, 'invoiceImport.totals')}</h3>
  <p class="detail-description">{t(locale, 'azureFocus.costHelp')}</p>
  {#if result.totals.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={heading + '-totals'} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'common.currency')}</th>
          <th scope="col">{t(locale, 'azureFocus.billingPeriod')}</th>
          {@render costHeaders()}
        </tr></thead>
        <tbody>
          {#each result.totals as total (`${total.currency}/${total.billingStart}/${total.billingEnd}`)}
            <tr data-azure-focus-currency={total.currency} data-azure-focus-billing-start={total.billingStart}>
              <th scope="row">{total.currency}</th>
              <td>{@render utc(total.billingStart)} – {@render utc(total.billingEnd)}</td>
              {@render costCells(total)}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
  <h3 class="detail-heading" id={heading + '-rows'}>{t(locale, 'azureFocus.rows')}</h3>
  {#if previewCount !== undefined && result.rows.length < previewCount}
    <p class="detail-description">{t(locale, 'azureFocus.previewRows', {
      shown: formatNumber(locale, result.rows.length), total: formatNumber(locale, previewCount)
    })}</p>
  {/if}
  {#if result.rows.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={heading + '-rows'} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'azureFocus.partition')}</th>
          <th scope="col">{t(locale, 'invoiceImport.row')}</th>
          <th scope="col">{t(locale, 'azureFocus.service')}</th>
          <th scope="col">{t(locale, 'azureFocus.resource')}</th>
          <th scope="col">{t(locale, 'azureFocus.chargePeriod')}</th>
          <th scope="col">{t(locale, 'azureFocus.billingPeriod')}</th>
          {@render costHeaders()}
        </tr></thead>
        <tbody>
          {#each result.rows as row (`${row.file}/${row.row}`)}
            <tr>
              <th scope="row"><bdi>{row.file}</bdi></th>
              <td>{formatNumber(locale, row.row)}</td>
              <td class="resource-cell"><bdi>{row.service || t(locale, 'common.emptyValue')}</bdi></td>
              <td class="resource-cell"><bdi>{row.resourceId || t(locale, 'common.emptyValue')}</bdi></td>
              <td>
                {#if row.chargeStart && row.chargeEnd}
                  {@render utc(row.chargeStart)} – {@render utc(row.chargeEnd)}
                {:else}
                  {t(locale, 'common.emptyValue')}
                {/if}
              </td>
              <td>{@render utc(row.billingStart)} – {@render utc(row.billingEnd)}</td>
              {@render costCells(row)}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'azureFocus.emptyRows')}</p>
  {/if}
{/snippet}

<style>
  .header-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .upload-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
    gap: 1.5rem;
    padding: 1rem;
  }

  .upload-grid form,
  .upload-grid input {
    min-inline-size: 0;
  }

  .scope-help,
  .scope-help ol {
    display: grid;
    gap: 0.6rem;
    align-content: start;
  }

  .scope-help ol,
  .source-files ul {
    padding-inline-start: 1.35rem;
  }

  .scope-help ol {
    list-style: decimal;
  }

  .scope-help li,
  .scope-help p,
  .undo p,
  .detail-description {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .scope-help a {
    justify-self: start;
    font-size: 0.85rem;
  }

  .snapshot-check {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: start;
    gap: 0.5rem;
  }

  .file-issues {
    padding-inline-start: 1.8rem;
    overflow-wrap: anywhere;
  }

  .panel-actions {
    padding: 0.8rem 1rem;
  }

  .detail-heading {
    padding: 1rem 1rem 0.45rem;
    border-block-start: 1px solid var(--border);
  }

  .detail-description {
    padding: 0 1rem 0.8rem;
  }

  .resource-cell {
    min-inline-size: 11rem;
    max-inline-size: 22rem;
    overflow-wrap: anywhere;
  }

  time,
  .amount {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .amount {
    text-align: end;
  }

  .overview-facts time {
    white-space: normal;
  }

  .source-files,
  .undo {
    border-block-start: 1px solid var(--border);
  }

  .source-files {
    padding: 0.8rem 1rem;
  }

  .source-files ul {
    display: grid;
    gap: 0.35rem;
    margin-block-start: 0.5rem;
    list-style: disc;
    overflow-wrap: anywhere;
  }

  .undo {
    display: grid;
    justify-items: start;
    gap: 0.65rem;
  }
</style>
