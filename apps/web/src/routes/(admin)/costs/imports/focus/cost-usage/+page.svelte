<script lang="ts">
  import { formatNumber, formatQuantity, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const importsPath = '/costs/imports';
  const archivePath = importsPath + '/focus/cost-usage';
  const deliveryPattern = '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{3})?Z';
  const errors = {
    badFile: 'focusCostUsage.errorBadFile',
    delivery: 'focusInvoice.errorDelivery',
    applicability: 'focusCostUsage.errorApplicability',
    encoding: 'focusCostUsage.errorEncoding',
    limit: 'focusCostUsage.errorLimit',
    expired: 'invoiceImport.errorExpired',
    conflict: 'focusCostUsage.errorConflict',
    unchanged: 'focusCostUsage.errorUnchanged',
    older: 'focusCostUsage.errorOlder',
    missing: 'invoiceImport.errorMissing',
    undone: 'invoiceImport.errorUndone'
  } as const;
  const issues = {
    header: 'focusInvoice.issueHeader',
    value: 'invoiceImport.issueValue',
    scope: 'focusInvoice.issueScope',
    limit: 'focusCostUsage.errorLimit',
    empty: 'focusCostUsage.issueEmpty'
  } as const;
  const costColumns = [
    ['BilledCost', 'focusCostUsage.billed'],
    ['EffectiveCost', 'focusCostUsage.effective'],
    ['ListCost', 'focusCostUsage.list'],
    ['ContractedCost', 'focusCostUsage.contracted']
  ] as const;
  const applicabilityGroups = [
    ['applicable', 'common.yes'],
    ['notApplicable', 'common.no'],
    ['unknown', 'common.unknown']
  ] as const;
  type Preview = NonNullable<NonNullable<PageProps['form']>['preview']>;
  type Batch = PageProps['data']['history']['items'][number];
  let locale = $derived(data.locale);
  let selectedId = $derived(data.batch?.batch.id ?? null);

  function queryFor(batch: string | null, before: string | null) {
    const query = new URLSearchParams();
    if (batch) query.set('batch', batch);
    if (before) query.set('before', before);
    return query;
  }

  function historyHref(batch: string | null, before: string | null, section: 'history' | 'batch') {
    const query = queryFor(batch, before);
    return archivePath + (query.size ? '?' + query : '') + '#focus-cost-usage-' + section;
  }

  function actionHref(action: 'preview' | 'confirm' | 'undo') {
    const query = queryFor(selectedId, data.history.before);
    return '?/' + action + (query.size ? '&' + query : '');
  }

  function batchStatus(batch: Batch) {
    if (batch.undoneAt) return 'invoiceImport.undone';
    return batch.active ? 'focusCostUsage.current' : 'focusCostUsage.archived';
  }
</script>

<svelte:head>
  <title>{t(locale, 'focusCostUsage.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'focusCostUsage.title')}</h1>
    <p class="page-description">{t(locale, 'focusCostUsage.description')}</p>
  </div>
  <a class="button button-secondary" href={importsPath}>{t(locale, 'invoiceImport.title')}</a>
</header>

{#if form?.fileError}
  <p class="feedback feedback-error" role="alert">{t(locale, errors[form.fileError])}</p>
{/if}

{#if data.canManage}
  <section class="panel" aria-labelledby="focus-cost-usage-upload">
    <header class="panel-heading">
      <div>
        <h2 id="focus-cost-usage-upload">{t(locale, 'invoiceImport.upload')}</h2>
        <p id="focus-cost-usage-limits">{t(locale, 'focusCostUsage.limits', {
          size: formatQuantity(locale, data.limits.bytes, 'bytes'),
          rows: formatNumber(locale, data.limits.rows),
          columns: formatNumber(locale, data.limits.columns)
        })}</p>
      </div>
    </header>
    <div class="upload-grid">
      <form class="stack-form" method="POST" enctype="multipart/form-data" action={actionHref('preview')}>
        {#if form?.fileIssues?.length}
          <ul class="feedback feedback-error file-issues" role="alert" data-focus-cost-usage-issues>
            {#each form.fileIssues as issue, index (index)}
              <li>
                {#if issue.row !== null}
                  <strong>{t(locale, 'invoiceImport.issueRow', {row: formatNumber(locale, issue.row)})}</strong> ·
                {/if}
                {#if issue.column}<code>{issue.column}</code> · {/if}
                {t(locale, issues[issue.code])}
                {#if issue.rule} · <code>{issue.rule}</code>{/if}
              </li>
            {/each}
          </ul>
        {/if}
        <label class="field">
          <span>{t(locale, 'focusCostUsage.file')}</span>
          <input type="file" name="file" accept=".csv,text/csv" aria-describedby="focus-cost-usage-limits" required />
        </label>
        <label class="field">
          <span>{t(locale, 'focusInvoice.delivery')}</span>
          <input
            type="text"
            name="deliveredAt"
            pattern={deliveryPattern}
            autocomplete="off"
            spellcheck="false"
            aria-describedby="focus-cost-usage-delivery-help"
            required
          />
          <small id="focus-cost-usage-delivery-help">{t(locale, 'focusInvoice.deliveryHelp', {
            format: 'YYYY-MM-DDTHH:mm:ssZ'
          })}</small>
        </label>
        <label class="snapshot-check">
          <input type="checkbox" name="complete" value="on" required />
          <span>{t(locale, 'focusCostUsage.complete')}</span>
        </label>
        <details class="applicability">
          <summary>{t(locale, 'focusCostUsage.declarations')}</summary>
          <div class="applicability-fields">
            <p id="focus-cost-usage-declarations-help">{t(locale, 'focusCostUsage.declarationsHelp')}</p>
            {#each data.capabilities as capability (capability)}
              <label class="field">
                <code>{capability}</code>
                <select name={'applicability.' + capability} aria-describedby="focus-cost-usage-declarations-help">
                  <option value="unknown">{t(locale, 'common.unknown')}</option>
                  <option value="yes">{t(locale, 'common.yes')}</option>
                  <option value="no">{t(locale, 'common.no')}</option>
                </select>
              </label>
            {/each}
          </div>
        </details>
        <div><button class="button button-primary" type="submit">{t(locale, 'invoiceImport.preview')}</button></div>
      </form>
      <div class="scope-help">
        <p>{t(locale, 'focusCostUsage.scopeHelp')}</p>
        <p>{t(locale, 'focusCostUsage.checksHelp')}</p>
      </div>
    </div>
  </section>
{/if}

{#if data.canManage && form?.preview}
  {@const preview = form.preview}
  <section class="panel" aria-labelledby="focus-cost-usage-preview">
    <header class="panel-heading">
      <div>
        <h2 id="focus-cost-usage-preview">{t(locale, 'invoiceImport.previewTitle')}</h2>
        <p>{t(locale, 'focusCostUsage.previewHelp')}</p>
      </div>
    </header>
    {@render scopeFacts(preview.scope, preview.deliveredAt, preview.rowCount)}
    {#if preview.previous}
      <p class="panel-note">
        <strong>{t(locale, 'focusInvoice.previous')}</strong> ·
        <a href={historyHref(preview.previous.id, data.history.before, 'batch')}>
          {@render utc(preview.previous.deliveredAt)}
        </a>
      </p>
    {/if}
    {@render totals(preview.totals, 'focus-cost-usage-preview-totals')}
    {@render validation(preview.validation)}
    {#if !preview.csvSafe}
      <p class="panel-note">{t(locale, 'focusInvoice.sourceOnly')}</p>
    {/if}
    <form class="panel-actions" method="POST" action={actionHref('confirm')}>
      <input type="hidden" name="preview" value={preview.token} />
      <button class="button button-primary" type="submit">{t(locale, 'focusInvoice.confirm')}</button>
    </form>
  </section>
{/if}

<section class="panel" aria-labelledby="focus-cost-usage-history">
  <header class="panel-heading"><h2 id="focus-cost-usage-history">{t(locale, 'invoiceImport.history')}</h2></header>
  {#if data.history.items.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="focus-cost-usage-history" tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'focusInvoice.importedAt')}</th>
          <th scope="col">{t(locale, 'invoiceImport.issuer')}</th>
          <th scope="col">{t(locale, 'invoiceImport.billingAccountId')}</th>
          <th scope="col">{t(locale, 'focusInvoice.period')}</th>
          <th scope="col">{t(locale, 'focusInvoice.delivery')}</th>
          <th scope="col">{t(locale, 'focusInvoice.rows')}</th>
          <th scope="col">{t(locale, 'common.status')}</th>
        </tr></thead>
        <tbody>
          {#each data.history.items as batch (batch.id)}
            <tr>
              <th scope="row">
                <a href={historyHref(batch.id, data.history.before, 'batch')}
                  aria-current={batch.id === selectedId ? 'true' : undefined}>
                  {@render utc(batch.createdAt)}
                </a>
              </th>
              <td>{batch.issuer}</td>
              <td>{batch.accountId}</td>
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
    <p class="panel-empty">{t(locale, 'focusCostUsage.emptyHistory')}</p>
  {/if}
  {#if data.history.before || data.history.next}
    <nav class="action-row panel-actions" aria-labelledby="focus-cost-usage-history">
      {#if data.history.before}
        <a class="button button-secondary" href={historyHref(selectedId, null, 'history')}>
          {t(locale, 'invoiceImport.recent')}
        </a>
      {/if}
      {#if data.history.next}
        <a class="button button-secondary" href={historyHref(selectedId, data.history.next, 'history')}>
          {t(locale, 'invoiceImport.older')}
        </a>
      {/if}
    </nav>
  {/if}
</section>

{#if data.batch}
  {@const {batch, totals: savedTotals, validation: savedValidation} = data.batch}
  <section class="panel" aria-labelledby="focus-cost-usage-batch">
    <header class="panel-heading">
      <div>
        <h2 id="focus-cost-usage-batch">{t(locale, 'invoiceImport.batch')}</h2>
        <p>{t(locale, batchStatus(batch))} · {@render utc(batch.createdAt)}</p>
      </div>
    </header>
    {@render scopeFacts(batch, batch.deliveredAt, batch.rowCount)}
    {#if batch.undoneAt}
      <p class="panel-note">{t(locale, 'invoiceImport.undoneAt', {date: batch.undoneAt})}</p>
    {:else}
      {#if savedTotals && savedValidation}
        {@render totals(savedTotals, 'focus-cost-usage-batch-totals')}
        {@render validation(savedValidation)}
      {/if}
      {#if data.canManage}
        {#if batch.active}
          <div class="panel-actions">
            <a class="button button-secondary" href={archivePath + '/' + batch.id + '/export'} download>
              {t(locale, batch.csvSafe ? 'focusInvoice.downloadCsv' : 'focusInvoice.downloadSource')}
            </a>
          </div>
          {#if !batch.csvSafe}<p class="panel-note">{t(locale, 'focusInvoice.unsafeCsv')}</p>{/if}
        {:else}
          <p class="panel-note">{t(locale, 'focusCostUsage.exportCurrent')}</p>
        {/if}
        <form class="panel-actions undo" method="POST" action={actionHref('undo')}>
          <input type="hidden" name="batchId" value={batch.id} />
          <p id="focus-cost-usage-undo-help">{t(locale, batch.active
            ? 'focusInvoice.undoActiveHelp'
            : 'focusInvoice.undoSupersededHelp')}</p>
          <button class="button button-danger" type="submit" aria-describedby="focus-cost-usage-undo-help">
            {t(locale, 'invoiceImport.undo')}
          </button>
        </form>
      {/if}
    {/if}
  </section>
{/if}

{#snippet utc(value: string)}
  <time datetime={value}>{value}</time>
{/snippet}

{#snippet scopeFacts(scope: Preview['scope'], deliveredAt: string, rowCount: number)}
  <dl class="overview-facts">
    <div><dt>{t(locale, 'invoiceImport.issuer')}</dt><dd>{scope.issuer}</dd></div>
    <div><dt>{t(locale, 'invoiceImport.billingAccountId')}</dt><dd>{scope.accountId}</dd></div>
    <div><dt>{t(locale, 'invoiceImport.billingPeriodStart')}</dt><dd>{@render utc(scope.periodStart)}</dd></div>
    <div><dt>{t(locale, 'invoiceImport.billingPeriodEnd')}</dt><dd>{@render utc(scope.periodEnd)}</dd></div>
    <div><dt>{t(locale, 'focusInvoice.delivery')}</dt><dd>{@render utc(deliveredAt)}</dd></div>
    <div><dt>{t(locale, 'focusInvoice.rows')}</dt><dd>{formatNumber(locale, rowCount)}</dd></div>
  </dl>
{/snippet}

{#snippet totals(items: Preview['totals'], heading: string)}
  <h3 id={heading} class="totals-heading">{t(locale, 'focusCostUsage.totals')}</h3>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
    <table class="cost-totals" data-focus-cost-usage-totals>
      <thead><tr>
        <th scope="col">{t(locale, 'common.currency')}</th>
        {#each costColumns as [column, label] (column)}
          <th scope="col" title={column}>{t(locale, label)}</th>
        {/each}
      </tr></thead>
      <tbody>
        {#each items as total (total.currency)}
          <tr>
            <th scope="row">{total.currency}</th>
            {#each costColumns as [column] (column)}<td>{total[column]}</td>{/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/snippet}

{#snippet validation(report: Preview['validation'])}
  <details class="validation">
    <summary>{t(locale, 'focusCostUsage.validation')}</summary>
    <p>{t(locale, 'focusCostUsage.checksHelp')}</p>
    <p>{t(locale, 'focusCostUsage.validationRevision', {revision: report.revision})}</p>
    <p>{t(locale, 'focusCostUsage.declarationsHelp')}</p>
    <dl>
      {#each applicabilityGroups as [state, label] (state)}
        {#if report.applicability[state].length}
          <dt>{t(locale, label)}</dt>
          <dd>
            <ul>
              {#each report.applicability[state] as capability (capability)}
                <li><code>{capability}</code></li>
              {/each}
            </ul>
          </dd>
        {/if}
      {/each}
    </dl>
  </details>
{/snippet}

<style>
  .upload-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
    gap: 1.5rem;
    padding: 1rem;
  }

  .scope-help,
  .applicability-fields {
    display: grid;
    gap: 0.65rem;
    align-content: start;
  }

  .scope-help p,
  .undo p,
  .applicability-fields p,
  .validation p {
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

  .panel-actions,
  .validation {
    padding: 0.8rem 1rem;
  }

  .totals-heading {
    padding: 1rem 1rem 0;
  }

  .undo {
    display: grid;
    justify-items: start;
    gap: 0.65rem;
    border-block-start: 1px solid var(--border);
  }

  summary {
    cursor: pointer;
  }

  .applicability-fields,
  .validation p,
  .validation dl {
    margin-block-start: 0.65rem;
  }

  .validation ul {
    padding-inline-start: 1.25rem;
  }

  .validation dt {
    font-weight: 600;
  }

  code {
    overflow-wrap: anywhere;
  }

  .cost-totals td {
    font-variant-numeric: tabular-nums;
  }
</style>
