<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatNumber, formatQuantity, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const importsPath = '/costs/imports';
  const focusPath = importsPath + '/focus';
  const awsPath = importsPath + '/aws';
  const deliveryPattern = '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{3})?Z';
  type Batch = NonNullable<PageProps['data']['batch']>['batch'];
  type Preview = NonNullable<NonNullable<PageProps['form']>['preview']>;
  const errors = {
    badFile: 'focusInvoice.errorBadFile',
    delivery: 'focusInvoice.errorDelivery',
    limit: 'invoiceImport.issueLimit',
    expired: 'invoiceImport.errorExpired',
    conflict: 'focusInvoice.errorConflict',
    unchanged: 'focusInvoice.errorUnchanged',
    older: 'focusInvoice.errorOlder',
    missing: 'invoiceImport.errorMissing',
    undone: 'invoiceImport.errorUndone'
  } as const;
  const issues = {
    header: 'focusInvoice.issueHeader',
    value: 'invoiceImport.issueValue',
    duplicate: 'focusInvoice.issueDuplicate',
    scope: 'focusInvoice.issueScope',
    limit: 'invoiceImport.issueLimit',
    empty: 'invoiceImport.issueEmpty'
  } as const;
  const statuses = {
    Open: 'focusInvoice.statusOpen',
    Issued: 'focusInvoice.statusIssued',
    Voided: 'focusInvoice.statusVoided'
  } as const;
  const exportErrors = {
    selection: 'focusInvoice.exportSelection',
    stale: 'focusInvoice.exportStale',
    invalid: 'focusInvoice.exportInvalid',
    scope: 'focusInvoice.exportScope',
    overlap: 'focusInvoice.exportOverlap',
    columns: 'focusInvoice.exportColumns',
    invoiceConflict: 'focusInvoice.exportInvoiceConflict',
    unsafe: 'focusInvoice.exportUnsafe',
    limit: 'focusInvoice.exportLimit'
  } as const;
  let locale = $derived(data.locale);
  let selectedId = $derived(data.batch?.batch.id ?? null);
  let exportBatchIds = $derived(form?.focusExportSelection ?? data.focusExportSelection);
  let visibleExportIds = $derived(new Set(data.history.items
    .filter((batch) => batch.active && !batch.undoneAt)
    .map((batch) => batch.id)));
  let showExportResult = $derived(!form?.focusExportSelection || (
    form.focusExportSelection.length === exportBatchIds.length &&
    form.focusExportSelection.every((id) => exportBatchIds.includes(id))
  ));

  function selectionQuery(batch: string | null, before: string | null) {
    const query = new URLSearchParams();
    if (batch) query.set('batch', batch);
    if (before) query.set('before', before);
    if (data.compareAws) query.set('compareAws', data.compareAws);
    return query;
  }

  function historyHref(batch: string | null, before: string | null, section: string) {
    const query = selectionQuery(batch, before);
    for (const id of exportBatchIds) query.append('exportBatch', id);
    return focusPath + (query.size ? '?' + query : '') + '#' + section;
  }

  function actionHref(action: 'preview' | 'confirm' | 'undo' | 'prepareExport') {
    const query = selectionQuery(selectedId, data.history.before);
    return '?/' + action + (query.size ? '&' + query : '');
  }

  function reconcileHref(awsBatch: string, invoiceBatch: string) {
    return awsPath + '/' + awsBatch + '/reconcile?' + new URLSearchParams({invoice: invoiceBatch});
  }

  function selectExportBatch(id: string, checked: boolean) {
    if (!checked) {
      exportBatchIds = exportBatchIds.filter((selected) => selected !== id);
    } else if (!exportBatchIds.includes(id) && exportBatchIds.length < data.exportLimits.batches) {
      exportBatchIds = [...exportBatchIds, id];
    }
  }

  function batchStatus(batch: Batch) {
    if (batch.undoneAt) return 'invoiceImport.undone';
    return batch.active ? 'focusInvoice.active' : 'focusInvoice.superseded';
  }
</script>

<svelte:head>
  <title>{t(locale, 'focusInvoice.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'focusInvoice.title')}</h1>
    <p class="page-description">{t(locale, 'focusInvoice.description')}</p>
  </div>
  <a class="button button-secondary" href={importsPath}>{t(locale, 'invoiceImport.title')}</a>
</header>

{#if form?.fileError}
  <p class="feedback feedback-error" role="alert">{t(locale, errors[form.fileError])}</p>
{/if}

<section class="panel" aria-labelledby="focus-invoice-upload">
  <header class="panel-heading">
    <div>
      <h2 id="focus-invoice-upload">{t(locale, 'invoiceImport.upload')}</h2>
      <p id="focus-invoice-limits">{t(locale, 'invoiceImport.limits', {
        size: formatQuantity(locale, data.limits.bytes, 'bytes'),
        rows: formatNumber(locale, data.limits.rows)
      })}</p>
    </div>
  </header>
  <div class="upload-grid">
    <form class="stack-form" method="POST" enctype="multipart/form-data" action={actionHref('preview')}>
      {#if form?.fileIssues?.length}
        <ul class="feedback feedback-error file-issues" role="alert">
          {#each form.fileIssues as issue (issue)}
            <li>
              {#if issue.row !== null}
                <strong>{t(locale, 'invoiceImport.issueRow', { row: formatNumber(locale, issue.row) })}</strong> ·
              {/if}
              {#if issue.column}
                <code>{issue.column}</code> ·
              {/if}
              {t(locale, issues[issue.code])}
            </li>
          {/each}
        </ul>
      {/if}
      <label class="field">
        <span>{t(locale, 'focusInvoice.file')}</span>
        <input type="file" name="file" accept=".csv,text/csv" aria-describedby="focus-invoice-limits" required />
      </label>
      <label class="field">
        <span>{t(locale, 'focusInvoice.delivery')}</span>
        <input
          type="text"
          name="deliveredAt"
          pattern={deliveryPattern}
          autocomplete="off"
          spellcheck="false"
          aria-describedby="focus-invoice-delivery-help"
          required
        />
        <small id="focus-invoice-delivery-help">{t(locale, 'focusInvoice.deliveryHelp', {
          format: 'YYYY-MM-DDTHH:mm:ssZ'
        })}</small>
      </label>
      <label class="snapshot-check">
        <input type="checkbox" name="complete" value="on" required />
        <span>{t(locale, 'focusInvoice.complete')}</span>
      </label>
      <div><button class="button button-primary" type="submit">{t(locale, 'invoiceImport.preview')}</button></div>
    </form>
    <div class="scope-help">
      <p>{t(locale, 'focusInvoice.scopeHelp')}</p>
      <p>{t(locale, 'focusInvoice.checksHelp')}</p>
    </div>
  </div>
</section>

{#if form?.preview}
  {@const preview = form.preview}
  <section class="panel" aria-labelledby="focus-invoice-preview">
    <header class="panel-heading"><h2 id="focus-invoice-preview">{t(locale, 'invoiceImport.previewTitle')}</h2></header>
    {@render scopeFacts(preview.scope, preview.deliveredAt)}
    {#if preview.previous}
      <p class="panel-note">
        <strong>{t(locale, 'focusInvoice.previous')}</strong> ·
        <a href={historyHref(preview.previous.id, data.history.before, 'focus-invoice-batch')}>
          {@render utc(preview.previous.deliveredAt)}
        </a> ·
        {t(locale, 'focusInvoice.detailCount', { rows: formatNumber(locale, preview.previous.rowCount) })}
      </p>
    {/if}
    {@render detailRows(preview, 'focus-invoice-preview')}
    {#if !preview.csvSafe}
      <p class="panel-note">{t(locale, 'focusInvoice.sourceOnly')}</p>
    {/if}
    <form class="panel-actions" method="POST" action={actionHref('confirm')}>
      <input type="hidden" name="preview" value={preview.token} />
      <button class="button button-primary" type="submit">{t(locale, 'focusInvoice.confirm')}</button>
    </form>
  </section>
{/if}

<section class="panel" aria-labelledby="focus-invoice-history">
  <header class="panel-heading">
    <div>
      <h2 id="focus-invoice-history">{t(locale, 'invoiceImport.history')}</h2>
      {#if data.history.items.length || exportBatchIds.length}
        <p id="focus-invoice-export-help">{t(locale, 'focusInvoice.exportHelp')}</p>
        <p id="focus-invoice-export-limits">{t(locale, 'focusInvoice.exportLimits', {
          batches: formatNumber(locale, data.exportLimits.batches),
          rows: formatNumber(locale, data.exportLimits.rows),
          size: formatQuantity(locale, data.exportLimits.bytes, 'bytes')
        })}</p>
      {/if}
    </div>
  </header>
  {#if data.compareAws}
    <div class="action-row panel-actions">
      <p>{t(locale, 'awsReconcile.chooseHelp')}</p>
      <a class="button button-secondary"
        href={awsPath + '?' + new URLSearchParams({batch: data.compareAws}) + '#aws-focus-batch'}>
        {t(locale, 'common.cancel')}
      </a>
    </div>
  {/if}
  {#if data.history.items.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="focus-invoice-history" tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'focusInvoice.exportSelect')}</th>
          <th scope="col">{t(locale, 'focusInvoice.importedAt')}</th>
          <th scope="col">{t(locale, 'invoiceImport.issuer')}</th>
          <th scope="col">{t(locale, 'invoiceImport.billingAccountId')}</th>
          <th scope="col">{t(locale, 'focusInvoice.period')}</th>
          <th scope="col">{t(locale, 'focusInvoice.delivery')}</th>
          <th scope="col">{t(locale, 'focusInvoice.rows')}</th>
          <th scope="col">{t(locale, 'common.status')}</th>
          {#if data.compareAws}<th scope="col">{t(locale, 'common.actions')}</th>{/if}
        </tr></thead>
        <tbody>
          {#each data.history.items as batch (batch.id)}
            <tr>
              <td>
                {#if visibleExportIds.has(batch.id)}
                  {@const checked = exportBatchIds.includes(batch.id)}
                  <input
                    type="checkbox"
                    name="exportBatch"
                    value={batch.id}
                    form="focus-invoice-export"
                    {checked}
                    disabled={!checked && exportBatchIds.length >= data.exportLimits.batches}
                    onchange={(event) => selectExportBatch(batch.id, event.currentTarget.checked)}
                    aria-label={t(locale, 'focusInvoice.exportSelectBatch', {
                      issuer: batch.issuer, account: batch.accountId, start: batch.periodStart, end: batch.periodEnd
                    })}
                  />
                {/if}
              </td>
              <th scope="row">
                <a href={historyHref(batch.id, data.history.before, 'focus-invoice-batch')}
                  aria-current={batch.id === selectedId ? 'true' : undefined}>
                  {@render utc(batch.createdAt)}
                </a>
              </th>
              <td id={data.compareAws ? 'issuer-' + batch.id : undefined}>{batch.issuer}</td>
              <td id={data.compareAws ? 'account-' + batch.id : undefined}>{batch.accountId}</td>
              <td id={data.compareAws ? 'period-' + batch.id : undefined}>
                {@render utc(batch.periodStart)} – {@render utc(batch.periodEnd)}
              </td>
              <td>{@render utc(batch.deliveredAt)}</td>
              <td>{formatNumber(locale, batch.rowCount)}</td>
              <td>{t(locale, batchStatus(batch))}</td>
              {#if data.compareAws}
                <td>
                  {#if batch.active && !batch.undoneAt}
                    <a href={reconcileHref(data.compareAws, batch.id)} data-sveltekit-preload-data="off"
                      aria-describedby={'issuer-' + batch.id + ' account-' + batch.id + ' period-' + batch.id}>
                      {t(locale, 'awsReconcile.compare')}
                    </a>
                  {/if}
                </td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'invoiceImport.emptyHistory')}</p>
  {/if}
  {#if data.history.items.length || exportBatchIds.length}
    <form
      id="focus-invoice-export"
      class="action-row panel-actions"
      method="POST"
      action={actionHref('prepareExport') + '#focus-invoice-export-result'}
      aria-describedby="focus-invoice-export-help focus-invoice-export-limits"
    >
      {#each exportBatchIds.filter((id) => !visibleExportIds.has(id)) as id (id)}
        <input type="hidden" name="exportBatch" value={id} />
      {/each}
      <button class="button button-primary" type="submit">{t(locale, 'focusInvoice.exportPreview')}</button>
      {#if exportBatchIds.length}
        <button class="button button-secondary" type="button" onclick={() => { exportBatchIds = []; }}>
          {t(locale, 'focusInvoice.exportClear')}
        </button>
      {/if}
      <span class="export-count" role="status">{t(locale, 'focusInvoice.exportCount', {
        count: formatNumber(locale, exportBatchIds.length)
      })}</span>
    </form>
  {/if}
  {#if showExportResult && form?.focusExportError}
    <div id="focus-invoice-export-result" class="panel-actions">
      <p class="feedback feedback-error" role="alert" data-focus-invoice-export-error>
        {t(locale, exportErrors[form.focusExportError])}
      </p>
    </div>
  {:else if showExportResult && form?.focusExport}
    {@const { summary, href } = form.focusExport}
    <section id="focus-invoice-export-result" class="export-result" aria-labelledby="focus-invoice-export-preview"
      data-focus-invoice-export-preview>
      <h3 id="focus-invoice-export-preview" class="totals-heading">{t(locale, 'focusInvoice.exportPreviewTitle')}</h3>
      <dl class="overview-facts">
        <div><dt>{t(locale, 'invoiceImport.issuer')}</dt><dd>{summary.issuer}</dd></div>
        <div><dt>{t(locale, 'invoiceImport.billingAccountId')}</dt><dd>{summary.accountId}</dd></div>
        <div><dt>{t(locale, 'focusInvoice.rows')}</dt><dd>{formatNumber(locale, summary.rowCount)}</dd></div>
        <div class="export-periods">
          <dt>{t(locale, 'focusInvoice.exportPeriods')}</dt>
          <dd>
            <ul>
              {#each summary.periods as period (period.id)}
                <li>{@render utc(period.periodStart)} – {@render utc(period.periodEnd)}</li>
              {/each}
            </ul>
          </dd>
        </div>
      </dl>
      <h4 class="totals-heading">{t(locale, 'focusInvoice.totals')}</h4>
      {@render issuedTotals(summary.totals)}
      <div class="panel-actions">
        <a class="button button-primary" {href} download>{t(locale, 'focusInvoice.exportDownload')}</a>
      </div>
    </section>
  {/if}
  {#if data.history.before || data.history.next}
    <nav class="action-row panel-actions" aria-labelledby="focus-invoice-history">
      {#if data.history.before}
        <a class="button button-secondary" href={historyHref(selectedId, null, 'focus-invoice-history')}>
          {t(locale, 'invoiceImport.recent')}
        </a>
      {/if}
      {#if data.history.next}
        <a class="button button-secondary" href={historyHref(selectedId, data.history.next, 'focus-invoice-history')}>
          {t(locale, 'invoiceImport.older')}
        </a>
      {/if}
    </nav>
  {/if}
</section>

{#if data.batch}
  {@const batch = data.batch.batch}
  <section class="panel" aria-labelledby="focus-invoice-batch">
    <header class="panel-heading">
      <div>
        <h2 id="focus-invoice-batch">{t(locale, 'invoiceImport.batch')}</h2>
        <p>{t(locale, batchStatus(batch))} · {@render utc(batch.createdAt)}</p>
      </div>
    </header>
    {@render scopeFacts(batch, batch.deliveredAt)}
    {#if batch.undoneAt}
      <p class="panel-note" role="status">{t(locale, 'invoiceImport.undoneAt', { date: batch.undoneAt })}</p>
    {:else}
      {#if data.compareAws && batch.active}
        <div class="action-row panel-actions">
          <a class="button button-secondary" href={reconcileHref(data.compareAws, batch.id)}
            data-sveltekit-preload-data="off">
            {t(locale, 'awsReconcile.compare')}
          </a>
        </div>
      {/if}
      {@render detailRows(data.batch, 'focus-invoice-batch')}
      <div class="action-row panel-actions">
        <a class="button button-secondary" href={focusPath + '/' + batch.id + '/export?format=source'} download>
          {t(locale, 'focusInvoice.downloadSource')}
        </a>
        {#if batch.csvSafe}
          <a class="button button-secondary" href={focusPath + '/' + batch.id + '/export?format=csv'} download>
            {t(locale, 'focusInvoice.downloadCsv')}
          </a>
        {/if}
      </div>
      {#if !batch.csvSafe}
        <p class="panel-note">{t(locale, 'focusInvoice.unsafeCsv')}</p>
      {/if}
      <form class="panel-actions undo" method="POST" action={actionHref('undo')}>
        <input type="hidden" name="batchId" value={batch.id} />
        <p id="focus-invoice-undo-help">{t(locale, batch.active
          ? 'focusInvoice.undoActiveHelp'
          : 'focusInvoice.undoSupersededHelp')}</p>
        <button class="button button-danger" type="submit" aria-describedby="focus-invoice-undo-help">
          {t(locale, 'invoiceImport.undo')}
        </button>
      </form>
    {/if}
  </section>
{/if}

{#snippet utc(value: string)}
  <time datetime={value}>{value}</time>
{/snippet}

{#snippet scopeFacts(scope: Preview['scope'], deliveredAt: string)}
  <dl class="overview-facts">
    <div><dt>{t(locale, 'invoiceImport.issuer')}</dt><dd>{scope.issuer}</dd></div>
    <div><dt>{t(locale, 'invoiceImport.billingAccountId')}</dt><dd>{scope.accountId}</dd></div>
    <div><dt>{t(locale, 'invoiceImport.billingPeriodStart')}</dt><dd>{@render utc(scope.periodStart)}</dd></div>
    <div><dt>{t(locale, 'invoiceImport.billingPeriodEnd')}</dt><dd>{@render utc(scope.periodEnd)}</dd></div>
    <div><dt>{t(locale, 'focusInvoice.delivery')}</dt><dd>{@render utc(deliveredAt)}</dd></div>
  </dl>
{/snippet}

{#snippet issuedTotals(totals: Preview['totals'])}
  {#if totals.length}
    <dl class="overview-facts">
      {#each totals as total (total.currency)}
        <div><dt>{total.currency}</dt><dd>{formatAlertValue(locale, total.amount, total.currency, 'money')}</dd></div>
      {/each}
    </dl>
  {:else}
    <p class="panel-note">{t(locale, 'focusInvoice.noIssued')}</p>
  {/if}
{/snippet}

{#snippet detailRows(result: NonNullable<PageProps['data']['batch']> | Preview, heading: string)}
  {@const hasPayments = result.rows.some((row) => row.paymentCurrency !== null && row.paymentCost !== null)}
  <h3 class="totals-heading">{t(locale, 'focusInvoice.totals')}</h3>
  {@render issuedTotals(result.totals)}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
    <table>
      <thead><tr>
        <th scope="col">{t(locale, 'invoiceImport.row')}</th>
        <th scope="col">{t(locale, 'invoiceImport.invoiceId')}</th>
        <th scope="col">{t(locale, 'focusInvoice.detailId')}</th>
        <th scope="col">{t(locale, 'common.status')}</th>
        <th scope="col">{t(locale, 'focusInvoice.category')}</th>
        <th scope="col">{t(locale, 'invoiceImport.billedAmount')}</th>
        {#if hasPayments}<th scope="col">{t(locale, 'focusInvoice.payment')}</th>{/if}
      </tr></thead>
      <tbody>
        {#each result.rows as row (row.row)}
          <tr>
            <th scope="row">{formatNumber(locale, row.row)}</th>
            <td>{row.invoiceId}</td>
            <td>{row.detailId}</td>
            <td>{t(locale, statuses[row.status])}</td>
            <td>{row.category}</td>
            <td>{formatAlertValue(locale, row.billedCost, row.currency, 'money')}</td>
            {#if hasPayments}
              <td>
                {#if row.paymentCurrency !== null && row.paymentCost !== null}
                  {formatAlertValue(locale, row.paymentCost, row.paymentCurrency, 'money')}
                {/if}
              </td>
            {/if}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  {#if hasPayments}<p class="panel-note">{t(locale, 'focusInvoice.paymentHelp')}</p>{/if}
{/snippet}

<style>
  .upload-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
    gap: 1.5rem;
    padding: 1rem;
  }

  .scope-help {
    display: grid;
    gap: 0.6rem;
    align-content: start;
  }

  .scope-help p,
  .undo p {
    color: var(--muted);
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
  }

  .panel-actions {
    padding: 0.8rem 1rem;
  }

  .totals-heading {
    padding: 1rem 1rem 0;
  }

  .export-count {
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .export-result {
    border-block: 1px solid var(--border);
  }

  .export-periods {
    grid-column: 1 / -1;
  }

  .export-periods ul {
    padding-inline-start: 1.25rem;
  }

  .undo {
    display: grid;
    justify-items: start;
    gap: 0.65rem;
    border-block-start: 1px solid var(--border);
  }
</style>
