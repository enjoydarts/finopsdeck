<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, formatQuantity, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const importsPath = '/costs/imports';
  const formats = [
    { name: 'csv', download: 'common.csv' },
    { name: 'json', download: 'common.json' }
  ] as const;
  const fieldLabels = {
    issuer: 'invoiceImport.issuer',
    billingAccountId: 'invoiceImport.billingAccountId',
    invoiceId: 'invoiceImport.invoiceId',
    currency: 'common.currency',
    billingPeriodStart: 'invoiceImport.billingPeriodStart',
    billingPeriodEnd: 'invoiceImport.billingPeriodEnd',
    issuedOn: 'invoiceImport.issuedOn',
    billedAmount: 'invoiceImport.billedAmount'
  } as const;
  const errors = {
    expired: 'invoiceImport.errorExpired',
    conflict: 'invoiceImport.errorConflict',
    badFile: 'invoiceImport.errorBadFile',
    limit: 'invoiceImport.issueLimit',
    missing: 'invoiceImport.errorMissing',
    undone: 'invoiceImport.errorUndone'
  } as const;
  const issues = {
    schema: 'invoiceImport.issueSchema',
    value: 'invoiceImport.issueValue',
    duplicate: 'invoiceImport.issueDuplicate',
    existing: 'invoiceImport.issueExisting',
    empty: 'invoiceImport.issueEmpty',
    limit: 'invoiceImport.issueLimit'
  } as const;
  let locale = $derived(data.locale);
  let selectedId = $derived(data.batch?.batch.id ?? null);

  function queryFor(batch: string | null, before: string | null) {
    const query = new URLSearchParams();
    if (batch) query.set('batch', batch);
    if (before) query.set('before', before);
    return query;
  }

  function historyHref(batch: string | null, before: string | null, section: string) {
    const query = queryFor(batch, before);
    return importsPath + (query.size ? '?' + query : '') + '#' + section;
  }

  function actionHref(action: 'preview' | 'confirm' | 'undo') {
    const query = queryFor(selectedId, data.history.before);
    return '?/' + action + (query.size ? '&' + query : '');
  }
</script>

<svelte:head>
  <title>{t(locale, 'invoiceImport.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'invoiceImport.title')}</h1>
    <p class="page-description">{t(locale, 'invoiceImport.description')}</p>
  </div>
  <div class="action-row">
    <a class="button button-secondary" href="/costs/imports/aws">{t(locale, 'awsFocus.title')}</a>
    <a class="button button-secondary" href="/costs/imports/azure">{t(locale, 'azureFocus.title')}</a>
    <a class="button button-secondary" href="/costs/imports/google-cloud">{t(locale, 'gcpBilling.title')}</a>
    <a class="button button-secondary" href="/costs/imports/google-cloud/focus">{t(locale, 'gcpFocus.title')}</a>
    <a class="button button-secondary" href="/costs/imports/vercel">{t(locale, 'vercelUsage.title')}</a>
    <a class="button button-secondary" href="/costs/imports/focus">{t(locale, 'focusInvoice.title')}</a>
    <a class="button button-secondary" href="/costs/imports/focus/cost-usage">{t(locale, 'focusCostUsage.title')}</a>
    <a class="button button-secondary" href="/costs">{t(locale, 'costs.title')}</a>
  </div>
</header>

{#if form?.fileError}
  <p class="feedback feedback-error" role="alert">{t(locale, errors[form.fileError])}</p>
{/if}

<section class="panel" aria-labelledby="invoice-file">
  <header class="panel-heading">
    <div>
      <h2 id="invoice-file">{t(locale, 'invoiceImport.upload')}</h2>
      <p id="invoice-file-limits">{t(locale, 'invoiceImport.limits', {
        size: formatQuantity(locale, data.limits.bytes, 'bytes'),
        rows: formatNumber(locale, data.limits.rows)
      })}</p>
    </div>
  </header>
  <div class="upload-grid">
    <form class="stack-form" method="POST" enctype="multipart/form-data" action={actionHref('preview')}>
      {#if form?.fileIssues?.length}
        <ul class="feedback feedback-error file-issues" role="alert">
          {#each form.fileIssues as issue (`${issue.row}/${issue.code}/${issue.field}`)}
            <li>
              {#if issue.row !== null}
                <strong>{t(locale, 'invoiceImport.issueRow', { row: formatNumber(locale, issue.row) })}</strong> ·
              {/if}
              {#if issue.field && Object.hasOwn(fieldLabels, issue.field)}
                <strong>{t(locale, fieldLabels[issue.field as keyof typeof fieldLabels])}</strong> ·
              {/if}
              {t(locale, issues[issue.code])}
            </li>
          {/each}
        </ul>
      {/if}
      <label class="field">
        <span>{t(locale, 'invoiceImport.format')}</span>
        <select name="format">
          {#each formats as format (format.name)}
            <option value={format.name}>{format.name.toUpperCase()}</option>
          {/each}
        </select>
      </label>
      <label class="field">
        <span>{t(locale, 'invoiceImport.file')}</span>
        <input type="file" name="file" accept=".csv,.json,text/csv,application/json"
          aria-describedby="invoice-file-limits" required />
      </label>
      <div><button class="button button-primary" type="submit">{t(locale, 'invoiceImport.preview')}</button></div>
    </form>
    <div class="template">
      <h3>{t(locale, 'invoiceImport.template')}</h3>
      <div class="action-row">
        {#each formats as format (format.name)}
          <a class="button button-secondary" href={importsPath + '/template?format=' + format.name} download>
            {t(locale, format.download)}
          </a>
        {/each}
      </div>
      <p>{t(locale, 'invoiceImport.templateFields')}</p>
      <ul class="template-fields">
        {#each data.fields as field (field)}
          <li><code>{field}</code></li>
        {/each}
      </ul>
      <p>{t(locale, 'invoiceImport.templateValues')}</p>
    </div>
  </div>
</section>

{#if form?.preview}
  <section class="panel" aria-labelledby="invoice-preview">
    <header class="panel-heading"><h2 id="invoice-preview">{t(locale, 'invoiceImport.previewTitle')}</h2></header>
    {@render invoiceRows(form.preview, 'invoice-preview')}
    <form class="panel-actions" method="POST" action={actionHref('confirm')}>
      <input type="hidden" name="preview" value={form.preview.token} />
      <button class="button button-primary" type="submit">{t(locale, 'invoiceImport.confirm')}</button>
    </form>
  </section>
{/if}

<section class="panel" aria-labelledby="invoice-history">
  <header class="panel-heading"><h2 id="invoice-history">{t(locale, 'invoiceImport.history')}</h2></header>
  {#if data.history.items.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="invoice-history" tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'invoiceImport.importedAt')}</th>
          <th scope="col">{t(locale, 'invoiceImport.format')}</th>
          <th scope="col">{t(locale, 'invoiceImport.rowCount')}</th>
          <th scope="col">{t(locale, 'common.status')}</th>
        </tr></thead>
        <tbody>
          {#each data.history.items as batch (batch.id)}
            <tr>
              <th scope="row">
                <a href={historyHref(batch.id, data.history.before, 'invoice-batch')}
                  aria-current={batch.id === selectedId ? 'true' : undefined}>
                  <time datetime={batch.createdAt}>{formatDateTime(locale, data.settings.timeZone, batch.createdAt)}</time>
                </a>
              </th>
              <td>{batch.format.toUpperCase()}</td>
              <td>{formatNumber(locale, batch.rowCount)}</td>
              <td>{t(locale, batch.undoneAt ? 'invoiceImport.undone' : 'invoiceImport.active')}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'invoiceImport.emptyHistory')}</p>
  {/if}
  {#if data.history.before || data.history.next}
    <nav class="action-row panel-actions" aria-labelledby="invoice-history">
      {#if data.history.before}
        <a class="button button-secondary" href={historyHref(selectedId, null, 'invoice-history')}>
          {t(locale, 'invoiceImport.recent')}
        </a>
      {/if}
      {#if data.history.next}
        <a class="button button-secondary" href={historyHref(selectedId, data.history.next, 'invoice-history')}>
          {t(locale, 'invoiceImport.older')}
        </a>
      {/if}
    </nav>
  {/if}
</section>

{#if data.batch}
  {@const batch = data.batch.batch}
  <section class="panel" aria-labelledby="invoice-batch">
    <header class="panel-heading">
      <div>
        <h2 id="invoice-batch">{t(locale, 'invoiceImport.batch')}</h2>
        <p>
          <time datetime={batch.createdAt}>{formatDateTime(locale, data.settings.timeZone, batch.createdAt)}</time>
          · {batch.format.toUpperCase()}
        </p>
      </div>
    </header>
    {#if batch.undoneAt}
      <p class="panel-empty" role="status">{t(locale, 'invoiceImport.undoneAt', {
        date: formatDateTime(locale, data.settings.timeZone, batch.undoneAt)
      })}</p>
    {:else}
      {@render invoiceRows(data.batch, 'invoice-batch')}
      <div class="action-row panel-actions">
        {#each formats as format (format.name)}
          <a class="button button-secondary" href={importsPath + '/' + batch.id + '/export?format=' + format.name} download>
            {t(locale, format.download)}
          </a>
        {/each}
      </div>
      <form class="panel-actions undo" method="POST" action={actionHref('undo')}>
        <input type="hidden" name="batchId" value={batch.id} />
        <p id="invoice-undo-help">{t(locale, 'invoiceImport.undoHelp')}</p>
        <button class="button button-danger" type="submit" aria-describedby="invoice-undo-help">
          {t(locale, 'invoiceImport.undo')}
        </button>
      </form>
    {/if}
  </section>
{/if}

{#snippet invoiceRows(
  result: NonNullable<PageProps['data']['batch']> | NonNullable<NonNullable<PageProps['form']>['preview']>,
  heading: string
)}
  <h3 class="totals-heading">{t(locale, 'invoiceImport.totals')}</h3>
  <dl class="overview-facts">
    {#each result.totals as total (total.currency)}
      <div>
        <dt>{total.currency}</dt>
        <dd>{formatAlertValue(locale, total.amount, total.currency, 'money')}</dd>
      </div>
    {/each}
  </dl>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
    <table>
      <thead><tr>
        <th scope="col">{t(locale, 'invoiceImport.row')}</th>
        <th scope="col">{t(locale, 'invoiceImport.issuer')}</th>
        <th scope="col">{t(locale, 'invoiceImport.billingAccountId')}</th>
        <th scope="col">{t(locale, 'invoiceImport.invoiceId')}</th>
        <th scope="col">{t(locale, 'invoiceImport.billingPeriodStart')}</th>
        <th scope="col">{t(locale, 'invoiceImport.billingPeriodEnd')}</th>
        <th scope="col">{t(locale, 'invoiceImport.issuedOn')}</th>
        <th scope="col">{t(locale, 'invoiceImport.billedAmount')}</th>
      </tr></thead>
      <tbody>
        {#each result.rows as { row, invoice } (row)}
          <tr>
            <th scope="row">{formatNumber(locale, row)}</th>
            <td>{invoice.issuer}</td>
            <td>{invoice.billingAccountId}</td>
            <td>{invoice.invoiceId}</td>
            <td><time datetime={invoice.billingPeriodStart}>{formatCalendarDate(locale, invoice.billingPeriodStart)}</time></td>
            <td><time datetime={invoice.billingPeriodEnd}>{formatCalendarDate(locale, invoice.billingPeriodEnd)}</time></td>
            <td><time datetime={invoice.issuedOn}>{formatCalendarDate(locale, invoice.issuedOn)}</time></td>
            <td>{formatAlertValue(locale, invoice.billedAmount, invoice.currency, 'money')}</td>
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

  .template {
    display: grid;
    gap: 0.55rem;
    align-content: start;
    min-inline-size: 0;
  }

  .template p,
  .undo p {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .template-fields {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.65rem;
    padding: 0;
    list-style: none;
  }

  .template-fields code {
    overflow-wrap: anywhere;
    font-size: 0.82rem;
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

  .undo {
    display: grid;
    justify-items: start;
    gap: 0.65rem;
    border-block-start: 1px solid var(--border);
  }
</style>
