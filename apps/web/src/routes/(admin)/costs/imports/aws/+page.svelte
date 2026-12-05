<script lang="ts">
  import { formatDateTime, formatNumber, formatQuantity, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const importsPath = '/costs/imports';
  const awsPath = importsPath + '/aws';
  const costUsagePath = awsPath + '/cost-usage';
  const batchHeading = 'aws-focus-batch';
  const previewHeading = 'aws-focus-preview';
  const historyHeading = 'aws-focus-history';
  const s3Heading = 'aws-focus-s3';
  const s3Result = 'aws-focus-s3-result';
  const reportingTimeZone = 'UTC';
  type Detail = NonNullable<PageProps['data']['batch']>;
  type Preview = Extract<NonNullable<PageProps['form']>, { state: 'ready' }>['preview'];
  type Amounts = Pick<Preview['rows'][number], 'billed' | 'effective' | 'contracted' | 'list'>;
  const costColumns = [
    ['billed', 'azureFocus.billed'],
    ['effective', 'providerDashboard.effective'],
    ['contracted', 'providerDashboard.contracted'],
    ['list', 'providerDashboard.list']
  ] as const;
  const errors = {
    badFile: 'awsFocus.errorBadFile',
    limit: 'awsFocus.issueLimit',
    unchanged: 'awsFocus.errorUnchanged',
    conflict: 'awsFocus.errorConflict',
    expired: 'invoiceImport.errorExpired',
    undone: 'awsFocus.errorUndone',
    missing: 'invoiceImport.errorMissing'
  } as const;
  const s3Errors = {
    invalid: 'awsFocus.s3ErrorInvalid',
    unavailable: 'awsFocus.s3ErrorUnavailable',
    quoteUnavailable: 'awsFocus.s3ErrorQuoteUnavailable',
    credentialsChanged: 'awsFocus.s3ErrorCredentialsChanged',
    unauthorized: 'awsFocus.s3ErrorUnauthorized',
    rateLimited: 'awsFocus.s3ErrorRateLimited',
    timeout: 'awsFocus.s3ErrorTimeout',
    unsupportedObject: 'awsFocus.s3ErrorUnsupportedObject',
    limit: 'awsFocus.s3ErrorLimit',
    providerFailure: 'awsFocus.s3ErrorProviderFailure',
    deliveryMismatch: 'awsFocus.s3ErrorDeliveryMismatch'
  } as const;
  const issues = {
    manifest: 'awsFocus.issueManifest',
    version: 'awsFocus.issueVersion',
    scope: 'awsFocus.issueScope',
    parts: 'awsFocus.issueParts',
    bytes: 'awsFocus.issueBytes',
    rows: 'awsFocus.issueRows',
    header: 'focusInvoice.issueHeader',
    value: 'invoiceImport.issueValue',
    limit: 'awsFocus.issueLimit'
  } as const;

  let locale = $derived(data.locale);
  let selectedId = $derived(data.batch?.batch.id ?? null);
  let monthFormatter = $derived(new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'long',
    timeZone: reportingTimeZone
  }));
  let costFormatter = $derived(new Intl.NumberFormat(locale, { maximumFractionDigits: 100 }));

  function selectionQuery(batch: string | null, before: string | null, page = 1) {
    const query = new URLSearchParams();
    if (batch) query.set('batch', batch);
    if (before) query.set('before', before);
    if (page > 1) query.set('page', String(page));
    return query;
  }

  function selectionHref(batch: string | null, before: string | null, section: string, page = 1) {
    const query = selectionQuery(batch, before, page);
    return awsPath + (query.size ? '?' + query : '') + '#' + section;
  }

  function actionHref(action: 'preview' | 'confirm' | 'undo' | 'quoteS3' | 'readS3', section?: string) {
    const query = selectionQuery(selectedId, data.history.before, data.batch?.page);
    return '?/' + action + (query.size ? '&' + query : '') + (section ? '#' + section : '');
  }

  function costUsageHref(batch: string) {
    return costUsagePath + '?' + new URLSearchParams({ anchor: batch });
  }

  function formatCost(value: string) {
    const fraction = value.split('.')[1];
    // Intl supports at most 100 fraction digits. Retain the exact decimal beyond that bound.
    return (fraction?.length ?? 0) > 100 ? value : costFormatter.format(value as `${number}`);
  }
</script>

<svelte:head>
  <title>{t(locale, 'awsFocus.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'awsFocus.title')}</h1>
    <p class="page-description">{t(locale, 'awsFocus.description')}</p>
  </div>
  <div class="header-actions">
    <a class="button button-secondary" href={costUsagePath}>{t(locale, 'awsNativeExport.title')}</a>
    <a class="button button-secondary" href={importsPath}>{t(locale, 'invoiceImport.title')}</a>
  </div>
</header>

{#if form && form.state !== 'ready' && form.state !== 'invalid' && form.state !== 's3Quote' && form.state !== 's3Error'}
  <p class="feedback feedback-error" role="alert">{t(locale, errors[form.state])}</p>
{/if}

<section class="panel" aria-labelledby="aws-focus-upload">
  <header class="panel-heading">
    <div>
      <h2 id="aws-focus-upload">{t(locale, 'awsFocus.upload')}</h2>
      <p id="aws-focus-limits">{t(locale, 'awsFocus.limits', {
        manifest: formatQuantity(locale, data.limits.manifestBytes, 'bytes'),
        parts: formatNumber(locale, data.limits.parts),
        compressed: formatQuantity(locale, data.limits.compressedBytes, 'bytes'),
        size: formatQuantity(locale, data.limits.bytes, 'bytes'),
        rows: formatNumber(locale, data.limits.rows),
        columns: formatNumber(locale, data.limits.columns),
        groups: formatNumber(locale, data.limits.groups)
      })}</p>
    </div>
  </header>
  <div class="upload-grid">
    <form class="stack-form" method="POST" enctype="multipart/form-data" action={actionHref('preview')}>
      {#if form?.state === 'invalid'}
        <ul class="feedback feedback-error file-issues" role="alert">
          {#each form.issues as issue (issue)}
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
        <span>{t(locale, 'awsFocus.manifest')}</span>
        <input type="file" name="manifest" accept=".json,application/json" aria-describedby="aws-focus-limits" required />
      </label>
      <label class="field">
        <span>{t(locale, 'awsFocus.parts')}</span>
        <input type="file" name="files" accept=".gz,.csv.gz,application/gzip,application/x-gzip"
          aria-describedby="aws-focus-limits" multiple required />
      </label>
      <label class="snapshot-check">
        <input type="checkbox" name="complete" value="yes" required />
        <span>{t(locale, 'awsFocus.complete')}</span>
      </label>
      <div><button class="button button-primary" type="submit">{t(locale, 'azureFocus.preview')}</button></div>
    </form>
    <div class="scope-help">
      <h3>{t(locale, 'awsFocus.prepare')}</h3>
      <ol>
        <li>{t(locale, 'awsFocus.prepareFormat')}</li>
        <li>{t(locale, 'awsFocus.prepareFiles')}</li>
        <li>{t(locale, 'awsFocus.prepareOverwrite')}</li>
      </ol>
      <p>{t(locale, 'awsFocus.credentials')}</p>
      <a href="https://docs.aws.amazon.com/cur/latest/userguide/dataexports-export-delivery.html">{t(locale, 'common.docs')}</a>
    </div>
  </div>
</section>

{#if data.canReadS3}
  <section class="panel" aria-labelledby={s3Heading}>
    <header class="panel-heading"><h2 id={s3Heading}>{t(locale, 'awsFocus.s3Title')}</h2></header>
    <div class="upload-grid">
      <div class="stack-form">
        {#if form?.state === 's3Error'}
          <p id={s3Result} class="feedback feedback-error" role="alert">{t(locale, s3Errors[form.error])}</p>
        {/if}
        {#if form?.state === 's3Quote'}
          {@const quote = form.quote}
          {@const connection = data.s3Connections.find((item) => item.id === quote.connectionId)}
          <h3>{t(locale, 'awsFocus.s3QuoteTitle')}</h3>
          <dl class="overview-facts s3-quote-facts">
            <div><dt>{t(locale, 'awsFocus.s3Connection')}</dt><dd><bdi>{connection?.label ?? quote.connectionId}</bdi></dd></div>
            <div><dt>{t(locale, 'awsFocus.s3ManifestUri')}</dt><dd><bdi>{quote.manifestUri}</bdi></dd></div>
            <div><dt>{t(locale, 'awsFocus.s3Owner')}</dt><dd><bdi>{quote.owner}</bdi></dd></div>
            <div><dt>{t(locale, 'awsFocus.s3Expires')}</dt><dd>{@render utc(quote.expiresAt)} {reportingTimeZone}</dd></div>
          </dl>
          <p id="aws-focus-s3-charge">{t(locale, 'awsFocus.s3Charge', {
            cost: formatNumber(locale, data.s3Budget.usd, {
              style: 'currency', currency: 'USD', currencyDisplay: 'code', maximumFractionDigits: 100
            }),
            requests: formatNumber(locale, data.s3Budget.requests),
            bytes: formatNumber(locale, data.s3Budget.bytes)
          })}</p>
          <p id="aws-focus-s3-exclusions">{t(locale, 'awsFocus.s3Exclusions')}</p>
          <form class="action-row" method="POST" action={actionHref('readS3', s3Result)}>
            <input type="hidden" name="quote" value={quote.id} />
            <button class="button button-primary" type="submit" name="acceptCharge" value="yes"
              aria-describedby="aws-focus-s3-charge aws-focus-s3-exclusions aws-focus-s3-requirements">{t(locale, 'awsFocus.s3Accept')}</button>
            <a class="button button-secondary" href={selectionHref(selectedId, data.history.before, s3Heading, data.batch?.page)}>
              {t(locale, 'common.cancel')}
            </a>
          </form>
        {:else if data.s3Connections.length}
          <form class="stack-form" method="POST" action={actionHref('quoteS3', s3Heading)}>
            <label class="field">
              <span>{t(locale, 'awsFocus.s3Connection')}</span>
              <select name="connection" required>
                <option value="" disabled selected>{t(locale, 'awsFocus.s3ChooseConnection')}</option>
                {#each data.s3Connections as connection (connection.id)}
                  <option value={connection.id}>{connection.label}</option>
                {/each}
              </select>
            </label>
            <label class="field">
              <span>{t(locale, 'awsFocus.s3ManifestUri')}</span>
              <input name="manifestUri" type="text" aria-describedby="aws-focus-s3-delivery"
                spellcheck={false} autocapitalize="none" required />
            </label>
            <label class="field">
              <span>{t(locale, 'awsFocus.s3Owner')}</span>
              <input name="owner" type="text" inputmode="numeric" pattern={'[0-9]{12}'} maxlength="12" required />
              <small>{t(locale, 'awsFocus.s3OwnerHelp')}</small>
            </label>
            <div><button class="button button-primary" type="submit">{t(locale, 'awsFocus.s3Estimate')}</button></div>
          </form>
        {:else}
          <p>{t(locale, 'awsFocus.s3NoConnection')}</p>
        {/if}
      </div>
      <div class="scope-help">
        <h3>{t(locale, 'awsFocus.s3Prepare')}</h3>
        <ol>
          <li>{t(locale, 'awsFocus.prepareFormat')}</li>
          <li id="aws-focus-s3-delivery">{t(locale, 'awsFocus.s3Delivery')}</li>
          <li id="aws-focus-s3-requirements">{t(locale, 'awsFocus.s3Requirements', { region: data.s3Budget.region })}</li>
          <li>{t(locale, 'awsFocus.s3Permissions', { current: 's3:GetObject', version: 's3:GetObjectVersion',
            metadata: 'metadata/', data: 'data/' })}</li>
        </ol>
        <a href="https://docs.aws.amazon.com/cur/latest/userguide/dataexports-export-delivery.html">{t(locale, 'common.docs')}</a>
        {#if form?.state === 's3Quote'}
          <a href="https://aws.amazon.com/s3/pricing/">{t(locale, 'awsFocus.s3Pricing')}</a>
        {/if}
      </div>
    </div>
  </section>
{/if}

{#if form?.state === 'ready'}
  {@const preview = form.preview}
  <section id={s3Result} class="panel" aria-labelledby={previewHeading} data-aws-focus-preview>
    <header class="panel-heading"><h2 id={previewHeading}>{t(locale, 'invoiceImport.previewTitle')}</h2></header>
    {@render scopeFacts(preview.scope, preview.executionId, preview.rowCount)}
    {@render detailRows(preview, previewHeading, preview.rowCount)}
    <div class="source-files">
      <h3>{t(locale, 'awsFocus.parts')}</h3>
      <ul>
        {#each preview.parts as part (part.name)}
          <li><bdi>{part.name}</bdi></li>
        {/each}
      </ul>
    </div>
    {#if preview.parts.some((part) => !part.csvSafe)}
      <p class="panel-note">{t(locale, 'awsFocus.unsafeCsv')}</p>
    {/if}
    <form class="panel-actions" method="POST" action={actionHref('confirm')}>
      <input type="hidden" name="preview" value={preview.token} />
      <button class="button button-primary" type="submit">{t(locale, 'invoiceImport.confirm')}</button>
    </form>
  </section>
{/if}

<section class="panel" aria-labelledby={historyHeading} data-aws-focus-history>
  <header class="panel-heading"><h2 id={historyHeading}>{t(locale, 'invoiceImport.history')}</h2></header>
  {#if data.history.items.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={historyHeading} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'focusInvoice.importedAt')}</th>
          <th scope="col">{t(locale, 'awsFocus.exportArn')}</th>
          <th scope="col">{t(locale, 'awsFocus.billingMonth')}</th>
          <th scope="col">{t(locale, 'awsFocus.executionId')}</th>
          <th scope="col">{t(locale, 'azureFocus.rows')}</th>
          <th scope="col">{t(locale, 'common.status')}</th>
          <th scope="col">{t(locale, 'common.actions')}</th>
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
              <td class="resource-cell"><bdi>{batch.exportArn}</bdi></td>
              <td>{@render billingMonth(batch.billingMonth)}</td>
              <td id={'aws-focus-execution-' + batch.id} class="resource-cell"><bdi>{batch.executionId}</bdi></td>
              <td>{formatNumber(locale, batch.rowCount)}</td>
              <td>{t(locale, batch.undoneAt ? 'invoiceImport.undone' : 'contracts.archived')}</td>
              <td>
                {#if !batch.undoneAt}
                  <a href={costUsageHref(batch.id)} aria-describedby={'aws-focus-execution-' + batch.id}>
                    {t(locale, 'common.export')}
                  </a>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'awsFocus.emptyHistory')}</p>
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
  {@const exportPath = awsPath + '/' + batch.id + '/export'}
  {@const comparePath = importsPath + '/focus?' + new URLSearchParams({compareAws: batch.id}) + '#focus-invoice-history'}
  <section class="panel" aria-labelledby={batchHeading} data-aws-focus-batch>
    <header class="panel-heading">
      <div>
        <h2 id={batchHeading}>{t(locale, 'invoiceImport.batch')}</h2>
        <p>{t(locale, batch.undoneAt ? 'invoiceImport.undone' : 'contracts.archived')} · {@render utc(batch.createdAt)}</p>
      </div>
    </header>
    {@render scopeFacts(batch, batch.executionId, batch.rowCount)}
    {#if batch.undoneAt}
      <p class="panel-note" role="status">{t(locale, 'invoiceImport.undoneAt', {
        date: formatDateTime(locale, reportingTimeZone, batch.undoneAt) + ' ' + reportingTimeZone
      })}</p>
    {:else}
      <div class="action-row panel-actions">
        <a class="button button-secondary" href={comparePath}>{t(locale, 'awsReconcile.chooseInvoice')}</a>
        <a class="button button-secondary" href={costUsageHref(batch.id)}>{t(locale, 'awsNativeExport.title')}</a>
      </div>
      {@render detailRows(detail, batchHeading)}
      {#if detail.totalPages > 1}
        <nav class="action-row panel-actions" aria-labelledby="aws-focus-row-pages">
          <p id="aws-focus-row-pages">{t(locale, 'providerDashboard.pageStatus', {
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
      <div class="source-files">
        <h3>{t(locale, 'awsFocus.downloads')}</h3>
        <ul>
          <li><a href={exportPath} download>{t(locale, 'awsFocus.manifest')}</a></li>
          {#each detail.parts as part (part.name)}
            {@const partPath = exportPath + '?part=' + encodeURIComponent(part.name)}
            <li>
              {#if part.csvSafe}
                <a href={partPath} download><bdi>{part.name}</bdi></a>
              {:else}
                <bdi>{part.name}</bdi>
              {/if}
              · <a href={partPath + '&format=text'} download aria-label={t(locale, 'awsFocus.downloadTextFor', {file: part.name})}>
                {t(locale, 'azureFocus.asText')}
              </a>
            </li>
          {/each}
        </ul>
      </div>
      {#if detail.parts.some((part) => !part.csvSafe)}
        <p class="panel-note">{t(locale, 'awsFocus.unsafeCsv')}</p>
      {/if}
      <form class="panel-actions undo" method="POST" action={actionHref('undo')}>
        <input type="hidden" name="batchId" value={batch.id} />
        <p id="aws-focus-undo-help">{t(locale, 'awsFocus.undoHelp')}</p>
        <button class="button button-danger" type="submit" aria-describedby="aws-focus-undo-help">
          {t(locale, 'invoiceImport.undo')}
        </button>
      </form>
    {/if}
  </section>
{/if}

{#snippet utc(value: string)}
  <time datetime={value} title={value}>{formatDateTime(locale, reportingTimeZone, value)}</time>
{/snippet}

{#snippet billingMonth(value: string)}
  <time datetime={value}>{monthFormatter.format(new Date(value + '-01T00:00:00Z'))}</time>
{/snippet}

{#snippet scopeFacts(scope: Preview['scope'], executionId: string, rowCount: number)}
  <dl class="overview-facts">
    <div><dt>{t(locale, 'awsFocus.exportArn')}</dt><dd><bdi>{scope.exportArn}</bdi></dd></div>
    <div><dt>{t(locale, 'awsFocus.billingMonth')}</dt><dd>{@render billingMonth(scope.billingMonth)}</dd></div>
    <div><dt>{t(locale, 'awsFocus.executionId')}</dt><dd><bdi>{executionId}</bdi></dd></div>
    <div><dt>{t(locale, 'azureFocus.rows')}</dt><dd>{formatNumber(locale, rowCount)}</dd></div>
  </dl>
{/snippet}

{#snippet costHeaders()}
  {#each costColumns as [field, label] (field)}
    <th class="amount" scope="col">{t(locale, label)}</th>
  {/each}
{/snippet}

{#snippet costCells(amounts: Amounts)}
  {#each costColumns as [field] (field)}
    <td class="amount">{formatCost(amounts[field])}</td>
  {/each}
{/snippet}

{#snippet detailRows(result: Detail | Preview, heading: string, previewCount?: number)}
  <h3 class="detail-heading" id={heading + '-totals'}>{t(locale, 'awsFocus.totals')}</h3>
  <p class="detail-description">{t(locale, 'awsFocus.costHelp')}</p>
  {#if result.totals.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={heading + '-totals'} tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">{t(locale, 'invoiceImport.billingAccountId')}</th>
          <th scope="col">{t(locale, 'azureFocus.billingPeriod')}</th>
          <th scope="col">{t(locale, 'common.currency')}</th>
          {@render costHeaders()}
          <th class="amount" scope="col">{t(locale, 'azureFocus.rows')}</th>
        </tr></thead>
        <tbody>
          {#each result.totals as total (JSON.stringify([total.billingAccountId, total.currency, total.billingStart, total.billingEnd]))}
            <tr data-aws-focus-currency={total.currency} data-aws-focus-billing-account={total.billingAccountId}
              data-aws-focus-billing-start={total.billingStart}>
              <th scope="row" class="resource-cell"><bdi>{total.billingAccountId}</bdi></th>
              <td>{@render utc(total.billingStart)} – {@render utc(total.billingEnd)}</td>
              <td>{total.currency}</td>
              {@render costCells(total)}
              <td class="amount">{formatNumber(locale, total.lines)}</td>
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
          <th scope="col">{t(locale, 'awsFocus.part')}</th>
          <th scope="col">{t(locale, 'invoiceImport.row')}</th>
          <th scope="col">{t(locale, 'invoiceImport.billingAccountId')}</th>
          <th scope="col">{t(locale, 'awsFocus.subAccountId')}</th>
          <th scope="col">{t(locale, 'invoiceImport.invoiceId')}</th>
          <th scope="col">{t(locale, 'azureFocus.service')}</th>
          <th scope="col">{t(locale, 'azureFocus.resource')}</th>
          <th scope="col">{t(locale, 'azureFocus.chargePeriod')}</th>
          <th scope="col">{t(locale, 'azureFocus.billingPeriod')}</th>
          <th scope="col">{t(locale, 'awsFocus.chargeCategory')}</th>
          <th scope="col">{t(locale, 'awsFocus.chargeClass')}</th>
          <th scope="col">{t(locale, 'common.currency')}</th>
          {@render costHeaders()}
        </tr></thead>
        <tbody>
          {#each result.rows as row (`${row.file}/${row.row}`)}
            <tr>
              <th scope="row" class="resource-cell"><bdi>{row.file}</bdi></th>
              <td>{formatNumber(locale, row.row)}</td>
              <td class="resource-cell"><bdi>{row.billingAccountId}</bdi></td>
              <td class="resource-cell"><bdi>{row.subAccountId || t(locale, 'common.emptyValue')}</bdi></td>
              <td class="resource-cell"><bdi>{row.invoiceId || t(locale, 'common.emptyValue')}</bdi></td>
              <td class="resource-cell"><bdi>{row.service || t(locale, 'common.emptyValue')}</bdi></td>
              <td class="resource-cell"><bdi>{row.resourceId || t(locale, 'common.emptyValue')}</bdi></td>
              <td>{@render utc(row.chargeStart)} – {@render utc(row.chargeEnd)}</td>
              <td>{@render utc(row.billingStart)} – {@render utc(row.billingEnd)}</td>
              <td><bdi>{row.chargeCategory}</bdi></td>
              <td><bdi>{row.chargeClass || t(locale, 'common.emptyValue')}</bdi></td>
              <td>{row.currency}</td>
              {@render costCells(row)}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="panel-empty">{t(locale, 'awsFocus.emptyRows')}</p>
  {/if}
{/snippet}

<style>
  .header-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-block-start: 0.28rem;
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

  .s3-quote-facts {
    padding: 0;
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
    min-inline-size: 8rem;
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
