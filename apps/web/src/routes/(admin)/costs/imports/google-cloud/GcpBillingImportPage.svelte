<script lang="ts">
  import type { Snippet } from 'svelte';
  import { formatAlertValue } from '$lib/alert-values';
  import { formatDateTime, formatNumber, formatQuantity, t } from '$lib/i18n';
  import type { PageProps as StandardPageProps } from './$types';
  import type { PageProps as FocusPageProps } from './focus/$types';

  type Props =
    | (Pick<StandardPageProps, 'data' | 'form'> & { variant: 'standard'; batchComparison: Snippet; comparisonOpen: boolean })
    | (Pick<FocusPageProps, 'data' | 'form'> & { variant: 'focus'; batchComparison: Snippet; comparisonOpen: boolean });
  type Detail = NonNullable<Props['data']['batch']>;
  type Batch = Detail['batch'];
  type Preview = NonNullable<NonNullable<Props['form']>['preview']>;
  type Amounts = Preview['totals'][number];

  let { data, form, variant, batchComparison, comparisonOpen }: Props = $props();

  const importsPath = '/costs/imports';
  const googleCloudPath = importsPath + '/google-cloud';
  const focusTable = 'gcp_billing_export_focus_<BILLING_ACCOUNT_ID>';
  const reportingTimeZone = 'UTC';
  const timestampExample = '2026-02-04T12:34:56Z';
  const variants = {
    standard: {
      path: googleCloudPath,
      idPrefix: 'gcp-billing',
      title: 'gcpBilling.title',
      description: 'gcpBilling.description',
      upload: 'gcpBilling.upload',
      capturedAtHelp: 'gcpBilling.capturedAtHelp',
      complete: 'gcpBilling.complete',
      prepareEvidence: 'gcpBilling.prepareEvidence',
      prepareFiles: 'gcpBilling.prepareFiles',
      emptyHistory: 'gcpBilling.emptyHistory',
      costHelp: 'gcpBilling.costHelp',
      docs: 'https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage',
      accept: '.json,.jsonl,.ndjson,application/json',
      issues: {
        scope: 'gcpBilling.issueScope',
        date: 'gcpBilling.issueDate',
        format: 'gcpBilling.issueFormat',
        source: 'gcpBilling.issueSource'
      }
    },
    focus: {
      path: googleCloudPath + '/focus',
      idPrefix: 'gcp-focus',
      title: 'gcpFocus.title',
      description: 'gcpFocus.description',
      upload: 'gcpFocus.upload',
      capturedAtHelp: 'gcpFocus.capturedAtHelp',
      complete: 'gcpFocus.complete',
      prepareEvidence: 'gcpFocus.prepareEvidence',
      prepareFiles: 'gcpFocus.prepareFiles',
      emptyHistory: 'gcpFocus.emptyHistory',
      costHelp: 'gcpFocus.costHelp',
      docs: 'https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-focus-setup',
      accept: '.json,.jsonl,.ndjson,application/json,application/x-ndjson',
      issues: {
        scope: 'gcpFocus.issueScope',
        date: 'gcpFocus.issueDate',
        format: 'gcpFocus.issueFormat',
        source: 'gcpFocus.issueSource'
      }
    }
  } as const;

  const standardCostColumns = [
    ['gross', 'gcpBilling.gross'],
    ['credits', 'gcpBilling.credits'],
    ['net', 'gcpBilling.net']
  ] as const;
  const focusCostColumns = [
    ['billed', 'providerDashboard.billed'],
    ['effective', 'providerDashboard.effective'],
    ['contracted', 'providerDashboard.contracted'],
    ['list', 'providerDashboard.list']
  ] as const;
  const costTypes = {
    regular: 'gcpBilling.regular',
    tax: 'gcpBilling.tax',
    adjustment: 'gcpBilling.adjustment',
    rounding_error: 'gcpBilling.rounding'
  } as const;
  const chargeCategories = {
    Usage: 'usage.title',
    Tax: 'gcpBilling.tax',
    Adjustment: 'gcpBilling.adjustment'
  } as const;
  const batchStatuses = {
    active: 'focusInvoice.active',
    superseded: 'focusInvoice.superseded',
    undone: 'invoiceImport.undone'
  } as const;
  const errors = {
    badFile: 'gcpBilling.errorBadFile',
    limit: 'gcpBilling.issueLimit',
    unchanged: 'focusInvoice.errorUnchanged',
    older: 'gcpBilling.errorOlder',
    conflict: 'gcpBilling.errorConflict',
    expired: 'invoiceImport.errorExpired',
    undone: 'invoiceImport.errorUndone',
    missing: 'invoiceImport.errorMissing'
  } as const;
  const commonIssues = {
    parts: 'gcpBilling.issueParts',
    rows: 'gcpBilling.issueRows',
    value: 'invoiceImport.issueValue',
    limit: 'gcpBilling.issueLimit'
  } as const;

  let format = $derived(variants[variant]);
  let isFocus = $derived(variant === 'focus');
  let issues = $derived({ ...commonIssues, ...format.issues });
  let uploadHeading = $derived(format.idPrefix + '-upload');
  let limitsId = $derived(format.idPrefix + '-limits');
  let capturedHelpId = $derived(format.idPrefix + '-captured-help');
  let previewHeading = $derived(format.idPrefix + '-preview');
  let historyHeading = $derived(format.idPrefix + '-history');
  let batchHeading = $derived(format.idPrefix + '-batch');
  let rowPagesId = $derived(format.idPrefix + '-row-pages');
  let undoHelpId = $derived(format.idPrefix + '-undo-help');
  let locale = $derived(data.locale);
  let selectedId = $derived(data.batch?.batch.id ?? null);
  let monthFormatter = $derived(new Intl.DateTimeFormat(locale, {
    timeZone: reportingTimeZone, calendar: 'gregory', year: 'numeric', month: 'long'
  }));

  function selectionQuery(batch: string | null, before: string | null, page = 1) {
    const query = new URLSearchParams();
    if (batch) query.set('batch', batch);
    if (before) query.set('before', before);
    if (page > 1) query.set('page', String(page));
    return query;
  }

  function selectionHref(batch: string | null, before: string | null, section: string, page = 1) {
    const query = selectionQuery(batch, before, page);
    if (comparisonOpen && batch === selectedId) query.set('compare', '1');
    return format.path + (query.size ? '?' + query : '') + '#' + section;
  }

  function actionHref(action: 'preview' | 'confirm' | 'undo') {
    const query = selectionQuery(selectedId, data.history.before, data.batch?.page);
    return '?/' + action + (query.size ? '&' + query : '');
  }

  function batchState(batch: Batch) {
    if (batch.undoneAt) return 'undone';
    return batch.active ? 'active' : 'superseded';
  }
</script>

<svelte:head>
  <title>{t(locale, format.title)} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, format.title)}</h1>
    <p class="page-description">{t(locale, format.description)}</p>
  </div>
  <a class="button button-secondary" href={importsPath}>{t(locale, 'invoiceImport.title')}</a>
</header>

{#if form?.fileError}
  <p class="feedback feedback-error" role="alert">{t(locale, errors[form.fileError])}</p>
{/if}

<section class="panel" aria-labelledby={uploadHeading}>
  <header class="panel-heading">
    <div>
      <h2 id={uploadHeading}>{t(locale, format.upload)}</h2>
      <p id={limitsId}>{t(locale, 'gcpBilling.limits', {
        parts: formatNumber(locale, data.limits.parts),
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
        <span>{t(locale, 'invoiceImport.billingAccountId')}</span>
        <input type="text" name="accountId" maxlength="20" spellcheck="false" autocomplete="off" required />
      </label>
      <label class="field">
        <span>{t(locale, 'gcpBilling.invoiceMonth')}</span>
        <input type="month" name="invoiceMonth" pattern="[0-9]{4}-[0-9]{2}" required />
      </label>
      <label class="field">
        <span>{t(locale, 'gcpBilling.expectedRows')}</span>
        <input type="number" name="expectedRows" min="1" max={data.limits.rows}
          aria-describedby={limitsId} required />
      </label>
      <label class="field">
        <span>{t(locale, 'gcpBilling.capturedAt')}</span>
        <input type="text" name="capturedAt" maxlength="40" spellcheck="false" autocomplete="off"
          aria-describedby={capturedHelpId} placeholder={timestampExample} required />
      </label>
      <p class="field-help" id={capturedHelpId}>
        {t(locale, format.capturedAtHelp, { format: timestampExample })}
      </p>
      <label class="field">
        <span>{t(locale, 'gcpBilling.files')}</span>
        <input type="file" name="files" accept={format.accept}
          aria-describedby={limitsId} multiple required />
      </label>
      <label class="snapshot-check">
        <input type="checkbox" name="complete" value="on" required />
        <span>{t(locale, format.complete)}</span>
      </label>
      <div><button class="button button-primary" type="submit">{t(locale, 'invoiceImport.preview')}</button></div>
    </form>
    <div class={['scope-help', { 'focus-guide': isFocus }]}>
      <h3>{t(locale, 'gcpBilling.prepare')}</h3>
      <ol>
        <li>
          {#if isFocus}
            {t(locale, 'gcpFocus.prepareScope', { table: focusTable })}
          {:else}
            {t(locale, 'gcpBilling.prepareScope')}
          {/if}
        </li>
        <li>{t(locale, format.prepareEvidence)}</li>
        <li>{t(locale, format.prepareFiles)}</li>
      </ol>
      {#if isFocus}
        <p>{t(locale, 'gcpFocus.previewHelp')}</p>
      {/if}
      <a href={format.docs}>
        {t(locale, 'common.docs')}
      </a>
    </div>
  </div>
</section>

{#if form?.preview}
  {@const preview = form.preview}
  <section class="panel" aria-labelledby={previewHeading}
    data-gcp-billing-preview={isFocus ? undefined : ''} data-gcp-focus-preview={isFocus ? '' : undefined}>
    <header class="panel-heading"><h2 id={previewHeading}>{t(locale, 'invoiceImport.previewTitle')}</h2></header>
    {@render scopeFacts(preview.scope, preview.capturedAt, preview.rowCount)}
    {#if preview.previous}
      <p class="panel-note">
        <strong>{t(locale, 'azureFocus.previous')}</strong> ·
        <a href={selectionHref(preview.previous.id, data.history.before, batchHeading)}>
          {@render utc(preview.previous.capturedAt)}
        </a> ·
        {t(locale, 'azureFocus.rowCount', { rows: formatNumber(locale, preview.previous.rowCount) })}
      </p>
    {/if}
    {@render detailRows(preview, previewHeading, preview.rowCount)}
    {@render sourceFiles(preview.parts)}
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
        <thead>
          <tr>
            <th scope="col">{t(locale, 'focusInvoice.importedAt')}</th>
            <th scope="col">{t(locale, 'invoiceImport.billingAccountId')}</th>
            <th scope="col">{t(locale, 'gcpBilling.invoiceMonth')}</th>
            <th scope="col">{t(locale, 'gcpBilling.capturedAt')}</th>
            <th scope="col">{t(locale, 'azureFocus.rows')}</th>
            <th scope="col">{t(locale, 'common.status')}</th>
          </tr>
        </thead>
        <tbody>
          {#each data.history.items as batch (batch.id)}
            <tr>
              <th scope="row">
                <a href={selectionHref(batch.id, data.history.before, batchHeading)}
                  aria-current={batch.id === selectedId ? 'true' : undefined}>
                  {@render utc(batch.createdAt)}
                </a>
              </th>
              <td><bdi>{batch.accountId}</bdi></td>
              <td>{@render invoiceMonth(batch.invoiceMonth)}</td>
              <td>{@render utc(batch.capturedAt)}</td>
              <td>{formatNumber(locale, batch.rowCount)}</td>
              <td>{t(locale, batchStatuses[batchState(batch)])}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, format.emptyHistory)}</p>
  {/if}
  {#if data.history.before || data.history.next}
    <nav class="action-row panel-actions" aria-labelledby={historyHeading}>
      {#if data.history.before}
        <a class="button button-secondary" href={selectionHref(selectedId, null, historyHeading, data.batch?.page)}>
          {t(locale, 'invoiceImport.recent')}
        </a>
      {/if}
      {#if data.history.next}
        <a class="button button-secondary"
          href={selectionHref(selectedId, data.history.next, historyHeading, data.batch?.page)}>
          {t(locale, 'invoiceImport.older')}
        </a>
      {/if}
    </nav>
  {/if}
</section>

{#if data.batch}
  {@const detail = data.batch}
  {@const batch = detail.batch}
  {@const state = batchState(batch)}
  <section class="panel" aria-labelledby={batchHeading} data-gcp-focus-batch-state={isFocus ? state : undefined}>
    <header class="panel-heading">
      <div>
        <h2 id={batchHeading}>{t(locale, 'invoiceImport.batch')}</h2>
        <p>{t(locale, batchStatuses[state])} · {@render utc(batch.createdAt)} · {reportingTimeZone}</p>
      </div>
    </header>
    {@render scopeFacts(batch, batch.capturedAt, batch.rowCount)}
    {#if batch.undoneAt}
      <p class="panel-note" role="status">{t(locale, 'invoiceImport.undoneAt', {
        date: formatDateTime(locale, reportingTimeZone, batch.undoneAt) + ' ' + reportingTimeZone
      })}</p>
    {:else}
      {#if batch.active}
        {@render batchComparison?.()}
      {/if}
      {@render detailRows(detail, batchHeading)}
      {#if detail.totalPages > 1}
        <nav class="action-row panel-actions" aria-labelledby={rowPagesId}>
          <p id={rowPagesId}>{t(locale, 'providerDashboard.pageStatus', {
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
      {@render sourceFiles(detail.parts, format.path + '/' + batch.id + '/export')}
      <form class="panel-actions undo" method="POST" action={actionHref('undo')}>
        <input type="hidden" name="batchId" value={batch.id} />
        <p id={undoHelpId}>{t(locale, batch.active
          ? 'gcpBilling.undoActiveHelp'
          : 'azureFocus.undoSupersededHelp')}</p>
        <button class="button button-danger" type="submit" aria-describedby={undoHelpId}>
          {t(locale, 'invoiceImport.undo')}
        </button>
      </form>
    {/if}
  </section>
{/if}

{#snippet utc(value: string)}
  <bdi><time datetime={value} title={value}>{formatDateTime(locale, reportingTimeZone, value)}</time></bdi>
{/snippet}

{#snippet invoiceMonth(month: string)}
  {@const value = month.slice(0, 4) + '-' + month.slice(4)}
  <time datetime={value}>{monthFormatter.format(new Date(value + '-01T00:00:00Z'))}</time>
{/snippet}

{#snippet scopeFacts(scope: Preview['scope'], capturedAt: string, rowCount: number)}
  <dl class="overview-facts">
    <div><dt>{t(locale, 'invoiceImport.billingAccountId')}</dt><dd><bdi>{scope.accountId}</bdi></dd></div>
    <div>
      <dt>{t(locale, 'gcpBilling.invoiceMonth')}</dt>
      <dd>{@render invoiceMonth(scope.invoiceMonth)}</dd>
    </div>
    <div><dt>{t(locale, 'gcpBilling.capturedAt')}</dt><dd>{@render utc(capturedAt)}</dd></div>
    <div><dt>{t(locale, 'azureFocus.rows')}</dt><dd>{formatNumber(locale, rowCount)}</dd></div>
  </dl>
{/snippet}

{#snippet sourceFiles(parts: Preview['parts'], exportPath?: string)}
  <div class="source-files">
    <h3>{t(locale, exportPath ? 'azureFocus.originalFiles' : 'gcpBilling.files')}</h3>
    <ul>
      {#each parts as part (part.name)}
        <li>
          {#if exportPath}
            <a href={exportPath + '?part=' + encodeURIComponent(part.name)} download><bdi>{part.name}</bdi></a>
          {:else}
            <bdi>{part.name}</bdi>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
{/snippet}

{#snippet costHeaders()}
  {#each isFocus ? focusCostColumns : standardCostColumns as [field, label] (field)}
    <th class="amount" scope="col">{t(locale, label)}</th>
  {/each}
{/snippet}

{#snippet costCells(amounts: Amounts)}
  {#if 'billed' in amounts}
    {#each focusCostColumns as [field] (field)}
      {@const value = amounts[field]}
      <td class="amount" data-gcp-focus-cost={field}>
        {#if value === null}
          <span class="unknown-amount">{t(locale, 'common.unknown')}</span>
        {:else}
          <bdi>{formatAlertValue(locale, value, amounts.currency, 'money')}</bdi>
        {/if}
      </td>
    {/each}
  {:else}
    {#each standardCostColumns as [field] (field)}
      <td class="amount">{formatAlertValue(locale, amounts[field], amounts.currency, 'money')}</td>
    {/each}
  {/if}
{/snippet}

{#snippet detailRows(result: Detail | Preview, heading: string, previewCount?: number)}
  <h3 class="detail-heading" id={heading + '-totals'}>{t(locale, 'invoiceImport.totals')}</h3>
  <p class="detail-description">{t(locale, format.costHelp)}</p>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-labelledby={heading + '-totals'} tabindex="0">
    <table>
      <thead>
        <tr>
          <th scope="col">{t(locale, 'common.currency')}</th>
          {@render costHeaders()}
        </tr>
      </thead>
      <tbody>
        {#each result.totals as total (total.currency)}
          <tr data-gcp-billing-currency={isFocus ? undefined : total.currency}
            data-gcp-focus-currency={isFocus ? total.currency : undefined}>
            <th scope="row">{total.currency}</th>
            {@render costCells(total)}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>

  <h3 class="detail-heading" id={heading + '-rows'}>{t(locale, 'azureFocus.rows')}</h3>
  {#if !isFocus}
    <p class="detail-description">{t(locale, 'gcpBilling.usageHelp')}</p>
  {/if}
  {#if previewCount !== undefined && result.rows.length < previewCount}
    <p class="detail-description">{t(locale, 'azureFocus.previewRows', {
      shown: formatNumber(locale, result.rows.length),
      total: formatNumber(locale, previewCount)
    })}</p>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-labelledby={heading + '-rows'} tabindex="0">
    <table>
      <thead>
        <tr>
          <th scope="col">{t(locale, 'gcpBilling.file')}</th>
          <th scope="col">{t(locale, 'invoiceImport.row')}</th>
          {#if isFocus}
            <th scope="col">{t(locale, 'awsFocus.chargeCategory')}</th>
            <th scope="col">{t(locale, 'awsFocus.chargeClass')}</th>
          {:else}
            <th scope="col">{t(locale, 'gcpBilling.costType')}</th>
          {/if}
          <th scope="col">{t(locale, 'azureFocus.service')}</th>
          <th scope="col">{t(locale, 'ociCostReport.sku')}</th>
          <th scope="col">{t(locale, 'projects.project')}</th>
          {#if isFocus}
            <th scope="col">{t(locale, 'azureFocus.resource')}</th>
            <th scope="col">{t(locale, 'azureFocus.chargePeriod')}</th>
          {:else}
            <th scope="col">{t(locale, 'gcpBilling.usagePeriod')}</th>
          {/if}
          <th scope="col">{t(locale, 'gcpBilling.exportTime')}</th>
          {@render costHeaders()}
        </tr>
      </thead>
      <tbody>
        {#each result.rows as row (`${row.file}/${row.row}`)}
          <tr>
            <th class="source-cell" scope="row"><bdi>{row.file}</bdi></th>
            <td>{formatNumber(locale, row.row)}</td>
            {#if 'chargeCategory' in row}
              <td>{t(locale, chargeCategories[row.chargeCategory])}</td>
              <td title={row.chargeClass ?? undefined}>
                {t(locale, row.chargeClass ? 'gcpFocus.correction' : 'common.emptyValue')}
              </td>
            {:else}
              <td>{t(locale, costTypes[row.costType])}</td>
            {/if}
            <td class="source-cell"><bdi>{row.service || t(locale, 'common.emptyValue')}</bdi></td>
            <td class="source-cell"><bdi>{row.sku || t(locale, 'common.emptyValue')}</bdi></td>
            <td class="source-cell"><bdi>{row.project || t(locale, 'common.emptyValue')}</bdi></td>
            {#if 'chargeCategory' in row}
              <td class="source-cell"><bdi>{row.resource || t(locale, 'common.emptyValue')}</bdi></td>
              <td>
                {#if row.chargeStart && row.chargeEnd}
                  {@render utc(row.chargeStart)} – {@render utc(row.chargeEnd)}
                {:else if row.chargeStart}
                  {t(locale, 'metric.periodStart')} {@render utc(row.chargeStart)}
                {:else if row.chargeEnd}
                  {t(locale, 'metric.periodEnd')} {@render utc(row.chargeEnd)}
                {:else}
                  {t(locale, 'metric.periodUnknown')}
                {/if}
              </td>
            {:else}
              <td>{@render utc(row.usageStart)} – {@render utc(row.usageEnd)}</td>
            {/if}
            <td>{@render utc(row.exportTime)}</td>
            {@render costCells(row)}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/snippet}

<style>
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

  .focus-guide ol {
    overflow-wrap: anywhere;
  }

  .scope-help li,
  .scope-help p,
  .field-help,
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

  .panel-actions,
  .source-files {
    padding: 0.8rem 1rem;
  }

  .detail-heading {
    padding: 1rem 1rem 0.45rem;
    border-block-start: 1px solid var(--border);
  }

  .detail-description {
    padding: 0 1rem 0.8rem;
  }

  .source-cell {
    min-inline-size: 8rem;
    max-inline-size: 16rem;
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

  .unknown-amount {
    color: var(--muted);
  }

  .overview-facts time {
    white-space: normal;
  }

  .source-files,
  .undo {
    border-block-start: 1px solid var(--border);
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
