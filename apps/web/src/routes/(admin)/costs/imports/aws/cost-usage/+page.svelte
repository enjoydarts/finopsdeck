<script lang="ts">
  import { navigating, page } from '$app/state';
  import { formatDateTime, formatNumber, formatQuantity, t } from '$lib/i18n';
  import type { AwsFocusIssue } from '$lib/server/aws-focus-format';
  import AwsFocusMonthComparison from './AwsFocusMonthComparison.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const awsPath = '/costs/imports/aws';
  const exportPath = awsPath + '/cost-usage';
  const selectionHeading = 'aws-cost-usage-selection';
  const resultId = 'aws-cost-usage-result';
  const comparisonId = 'aws-focus-month-comparison';
  const comparisonResultId = comparisonId + '-result';
  const timeZone = 'UTC';
  const costColumns = [
    ['billed', 'azureFocus.billed'],
    ['effective', 'providerDashboard.effective'],
    ['contracted', 'providerDashboard.contracted'],
    ['list', 'providerDashboard.list']
  ] as const;
  const errors = {
    selection: 'awsNativeExport.errorSelection',
    scope: 'awsNativeExport.errorScope',
    duplicate_month: 'awsNativeExport.errorDuplicateMonth',
    columns: 'awsNativeExport.errorColumns',
    value: 'awsNativeExport.errorValue',
    unsafe_csv: 'awsNativeExport.errorUnsafeCsv',
    limit: 'awsNativeExport.errorLimit',
    unavailable: 'awsNativeExport.errorUnavailable',
    archive: 'awsNativeExport.errorArchive'
  } as const;

  let locale = $derived(data.locale);
  let selectedIds = $derived(data.selectedIds);
  let visibleIds = $derived(new Set(data.candidates.map(({ id }) => id)));
  let offPageAnchor = $derived(data.anchorCandidate && selectedIds.includes(data.anchorCandidate.id) &&
    !visibleIds.has(data.anchorCandidate.id) ? data.anchorCandidate : null);
  let before = $derived(page.url.searchParams.get('before'));
  let filterFrom = $derived(data.months.from);
  let filterTo = $derived(data.months.to);
  let pending = $derived(navigating.to?.url.pathname === exportPath);
  let sameSelection = $derived(selectedIds.length === data.selectedIds.length &&
    data.selectedIds.every((id) => selectedIds.includes(id)));
  let result = $derived(sameSelection ? data.result : null);
  let comparison = $derived(sameSelection ? form?.monthComparison : undefined);
  let comparisonCandidates = $derived(offPageAnchor ? [...data.candidates, offPageAnchor] : data.candidates);
  let monthFormatter = $derived(new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'long', timeZone
  }));
  let costFormatter = $derived(new Intl.NumberFormat(locale, { maximumFractionDigits: 100 }));
  let signedCostFormatter = $derived(new Intl.NumberFormat(locale, { maximumFractionDigits: 100, signDisplay: 'always' }));
  let digitFormatter = $derived(new Intl.NumberFormat(locale, { useGrouping: false }));

  function monthLabel(month: string) {
    return monthFormatter.format(new Date(month + '-01T00:00:00Z'));
  }

  function exportName(arn: string) {
    return arn.slice(arn.lastIndexOf('/') + 1).replace(/-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i, '');
  }

  function formatCost(value: string, signed = false) {
    const showSign = signed && value !== '0';
    const [whole, fraction = ''] = value.split('.');
    if (fraction.length <= 100) return (showSign ? signedCostFormatter : costFormatter).format(value as `${number}`);

    // Intl handles up to 100 fraction digits per call. Format the remaining digits without rounding.
    const leading = whole + '.' + fraction.slice(0, 100);
    const tail = Array.from(fraction.slice(100), (digit) => digitFormatter.format(Number(digit))).join('');
    return formatNumber(locale, leading, {
      minimumFractionDigits: 100, maximumFractionDigits: 100, signDisplay: showSign ? 'always' : 'auto'
    }) + tail;
  }

  function batchQuery(ids: string[]) {
    return new URLSearchParams(ids.map((id) => ['batch', id]));
  }

  function sourceHref(batch: string) {
    return awsPath + '?' + new URLSearchParams({ batch }) + '#aws-focus-batch';
  }

  function selectionQuery(cursor: string | null, ids: string[]) {
    const query = batchQuery(ids);
    if (data.anchor) query.set('anchor', data.anchor);
    if (data.months.from) query.set('from', data.months.from);
    if (data.months.to) query.set('to', data.months.to);
    if (cursor) query.set('before', cursor);
    return query;
  }

  function browseHref(cursor: string | null, ids: string[]) {
    const query = selectionQuery(cursor, ids);
    query.set('preview', '0');
    return exportPath + '?' + query + '#' + selectionHeading;
  }

  function comparisonAction() {
    const query = selectionQuery(before, selectedIds);
    if (sameSelection && result) {
      const preview = page.url.searchParams.get('preview');
      if (preview !== null) query.set('preview', preview);
    } else {
      query.set('preview', '0');
    }
    return '?/compareMonths&' + query + '#' + comparisonResultId;
  }

  function selectBatch(id: string, checked: boolean) {
    if (checked && selectedIds.length < data.limit) selectedIds = [...selectedIds, id];
    if (!checked) selectedIds = selectedIds.filter((selected) => selected !== id);
  }
</script>

<svelte:head>
  <title>{t(locale, 'awsNativeExport.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'awsNativeExport.title')}</h1>
    <p class="page-description">{t(locale, 'awsNativeExport.description')}</p>
  </div>
  <a class="button button-secondary" href={awsPath}>{t(locale, 'awsFocus.title')}</a>
</header>

<section class="panel" aria-labelledby={selectionHeading} aria-busy={pending}>
  <header class="panel-heading">
    <div>
      <h2 id={selectionHeading}>{t(locale, 'awsNativeExport.selectTitle')}</h2>
      <p id="aws-cost-usage-selection-help">{t(locale, 'awsNativeExport.selectHelp', {
        count: formatNumber(locale, data.limit)
      })}</p>
    </div>
  </header>

  <form method="GET" action={exportPath + '#' + selectionHeading} class="month-filter"
    aria-labelledby="aws-cost-usage-filter-months">
    <input type="hidden" name="preview" value="0" />
    {#if data.anchor}<input type="hidden" name="anchor" value={data.anchor} />{/if}
    {#each selectedIds as id (id)}
      <input type="hidden" name="batch" value={id} />
    {/each}
    <fieldset>
      <legend id="aws-cost-usage-filter-months">{t(locale, 'awsNativeExport.filterMonths')}</legend>
      <div class="filter-fields">
        <label class="field">
          <span>{t(locale, 'common.from')}</span>
          <input type="month" name="from" bind:value={filterFrom} min="0001-01" max={filterTo || '9999-12'}
            pattern="[0-9]{4}-(0[1-9]|1[0-2])" />
        </label>
        <label class="field">
          <span>{t(locale, 'common.to')}</span>
          <input type="month" name="to" bind:value={filterTo} min={filterFrom || '0001-01'} max="9999-12"
            pattern="[0-9]{4}-(0[1-9]|1[0-2])" />
        </label>
        <button class="button button-secondary" type="submit">{t(locale, 'common.apply')}</button>
      </div>
    </fieldset>
  </form>

  <form method="GET" action={exportPath + '#' + resultId} aria-describedby="aws-cost-usage-selection-help">
    {#if data.anchor}<input type="hidden" name="anchor" value={data.anchor} />{/if}
    {#if before}<input type="hidden" name="before" value={before} />{/if}
    {#if data.months.from}<input type="hidden" name="from" value={data.months.from} />{/if}
    {#if data.months.to}<input type="hidden" name="to" value={data.months.to} />{/if}
    {#each selectedIds.filter((id) => !visibleIds.has(id)) as id (id)}
      <input type="hidden" name="batch" value={id} />
    {/each}
    {#if offPageAnchor}
      {@const { id, billingMonth, executionId } = offPageAnchor}
      <div class="off-page-anchor">
        <div>
          <p>{t(locale, 'awsNativeExport.offPageSelection')}</p>
          <time datetime={billingMonth}>{monthLabel(billingMonth)}</time> ·
          <a href={sourceHref(id)}><bdi>{executionId}</bdi></a>
          {@render exportScope(offPageAnchor.exportArn)}
        </div>
        <a class="button button-secondary" href={browseHref(before, selectedIds.filter((selected) => selected !== id))}>
          {t(locale, 'awsNativeExport.removeDelivery')}
        </a>
      </div>
    {/if}
    {#if data.candidates.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll candidate-table" role="region" aria-labelledby={selectionHeading} tabindex="0">
        <table>
          <thead><tr>
            <th scope="col"><span class="visually-hidden">{t(locale, 'focusInvoice.exportSelect')}</span></th>
            <th scope="col">{t(locale, 'awsFocus.billingMonth')}</th>
            <th scope="col">{t(locale, 'awsFocus.executionId')}</th>
            <th scope="col">{t(locale, 'focusInvoice.importedAt')}</th>
            <th class="amount" scope="col">{t(locale, 'metric.rows')}</th>
          </tr></thead>
          <tbody>
            {#each data.candidates as candidate (candidate.id)}
              {@const checked = selectedIds.includes(candidate.id)}
              <tr>
                <td class="select-cell">
                  <label class="batch-option">
                    <input type="checkbox" name="batch" value={candidate.id} {checked}
                      disabled={!checked && selectedIds.length >= data.limit}
                      onchange={(event) => selectBatch(candidate.id, event.currentTarget.checked)} />
                    <span class="visually-hidden">{t(locale, 'awsNativeExport.selectBatch', {
                      month: monthLabel(candidate.billingMonth), execution: candidate.executionId
                    })}</span>
                  </label>
                </td>
                <th scope="row"><time datetime={candidate.billingMonth}>{monthLabel(candidate.billingMonth)}</time></th>
                <td class="execution">
                  <a href={sourceHref(candidate.id)}><bdi>{candidate.executionId}</bdi></a>
                  {@render exportScope(candidate.exportArn)}
                </td>
                <td>{@render utc(candidate.createdAt)}</td>
                <td class="amount">{formatNumber(locale, candidate.rowCount)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="panel-empty">{t(locale, 'awsNativeExport.noCandidates')}</p>
    {/if}
    {#if data.candidates.length || selectedIds.length || data.result?.state === 'invalid'}
      <div class="selection-actions">
        <button class="button button-primary" type="submit" name="preview" value="1">{t(locale, 'focusInvoice.exportPreview')}</button>
        {#if data.canDownload}
          <button class="button button-secondary" type="submit" name="preview" value="0"
            formaction={exportPath + '#' + comparisonId}>{t(locale, 'awsMonthComparison.open')}</button>
        {/if}
        {#if selectedIds.length}
          <a class="button button-secondary" href={browseHref(before, [])}>{t(locale, 'focusInvoice.exportClear')}</a>
        {/if}
        <p role="status">{t(locale, 'focusInvoice.exportCount', { count: formatNumber(locale, selectedIds.length) })}</p>
      </div>
    {/if}
  </form>

  {#if data.previous !== null || data.next}
    <nav class="selection-actions" aria-labelledby={selectionHeading}>
      {#if data.previous !== null}
        <a class="button button-secondary" href={browseHref(data.previous, selectedIds)}>{t(locale, 'projects.previous')}</a>
      {/if}
      {#if data.next}
        <a class="button button-secondary" href={browseHref(data.next, selectedIds)}>{t(locale, 'projects.next')}</a>
      {/if}
    </nav>
  {/if}
</section>

{#if data.canDownload}
  <AwsFocusMonthComparison {locale} id={comparisonId} resultId={comparisonResultId} {selectedIds}
    candidates={comparisonCandidates} {comparison} action={comparisonAction()} {monthLabel} {formatCost} {sourceHref} />
{/if}

{#if result?.state === 'invalid'}
  {@const billingMonth = 'billingMonth' in result ? result.billingMonth : undefined}
  {@const issue = 'issue' in result ? result.issue as AwsFocusIssue : undefined}
  <section class="panel" id={resultId} aria-labelledby="aws-cost-usage-preview-title"
    data-aws-cost-usage-export-state="invalid">
    <header class="panel-heading"><h2 id="aws-cost-usage-preview-title">{t(locale, 'awsNativeExport.previewTitle')}</h2></header>
    <div class="result-body">
      <div class="feedback feedback-error" role="alert">
        <p>{t(locale, errors[result.reason])}</p>
        {#if billingMonth || issue?.file || issue?.column || issue?.row != null}
          <ul class="issue-details">
            {#if billingMonth}
              <li>{t(locale, 'awsFocus.billingMonth')} · <time datetime={billingMonth}>{monthLabel(billingMonth)}</time></li>
            {/if}
            {#if issue?.file}<li>{t(locale, 'awsFocus.part')} · <bdi>{issue.file}</bdi></li>{/if}
            {#if issue?.column}<li>{t(locale, 'awsNativeExport.column')} · <code>{issue.column}</code></li>{/if}
            {#if issue?.row != null}
              <li>{t(locale, 'invoiceImport.issueRow', { row: formatNumber(locale, issue.row) })}</li>
            {/if}
          </ul>
        {/if}
      </div>
    </div>
  </section>
{:else if result?.state === 'ready'}
  <section class="panel" id={resultId} aria-labelledby="aws-cost-usage-preview-title"
    data-aws-cost-usage-export-state="ready">
    <header class="panel-heading">
      <div>
        <h2 id="aws-cost-usage-preview-title">{t(locale, 'awsNativeExport.previewTitle')}</h2>
        <p>{t(locale, 'awsNativeExport.nativeCurrencies')}</p>
      </div>
    </header>
    <dl class="overview-facts">
      <div class="export-arn"><dt>{t(locale, 'awsFocus.exportArn')}</dt><dd><bdi>{result.exportArn}</bdi></dd></div>
      <div><dt>{t(locale, 'azureFocus.rows')}</dt><dd>{formatNumber(locale, result.rowCount)}</dd></div>
      <div><dt>{t(locale, 'awsNativeExport.fileSize')}</dt><dd>{formatQuantity(locale, result.bytes, 'bytes')}</dd></div>
    </dl>
    {#each result.months as month (month.billingMonth)}
      <section class="preview-month" aria-labelledby={'aws-cost-usage-' + month.billingMonth}>
        <header class="month-heading">
          <h3 id={'aws-cost-usage-' + month.billingMonth}>
            <time datetime={month.billingMonth}>{monthLabel(month.billingMonth)}</time>
          </h3>
          <p>{t(locale, 'awsFocus.executionId')} · <bdi>{month.executionId}</bdi></p>
          <p>{t(locale, 'azureFocus.rowCount', { rows: formatNumber(locale, month.rowCount) })}</p>
        </header>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
        <div class="table-scroll" role="region" aria-labelledby={'aws-cost-usage-' + month.billingMonth} tabindex="0">
          <table>
            <thead><tr>
              <th scope="col">{t(locale, 'invoiceImport.billingAccountId')}</th>
              <th scope="col">{t(locale, 'azureFocus.billingPeriod')}</th>
              <th scope="col">{t(locale, 'common.currency')}</th>
              {#each costColumns as [field, label] (field)}
                <th class="amount" scope="col">{t(locale, label)}</th>
              {/each}
              <th class="amount" scope="col">{t(locale, 'metric.rows')}</th>
            </tr></thead>
            <tbody>
              {#each month.totals as total (JSON.stringify([total.billingAccountId, total.currency, total.billingStart, total.billingEnd]))}
                <tr>
                  <th scope="row"><bdi>{total.billingAccountId}</bdi></th>
                  <td>{@render utc(total.billingStart)} – {@render utc(total.billingEnd)}</td>
                  <td><bdi>{total.currency}</bdi></td>
                  {#each costColumns as [field] (field)}
                    <td class="amount">{formatCost(total[field])}</td>
                  {/each}
                  <td class="amount">{formatNumber(locale, total.lines)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/each}
    <div class="result-body download-area">
      {#if data.canDownload}
        <p id="aws-cost-usage-privacy">{t(locale, 'awsNativeExport.privacy')}</p>
        <a class="button button-primary" href={exportPath + '/export?' + batchQuery(data.selectedIds)} download
          aria-describedby="aws-cost-usage-privacy" data-aws-cost-usage-export-download>{t(locale, 'common.csv')}</a>
      {:else}
        <p>{t(locale, 'awsNativeExport.downloadRestricted')}</p>
      {/if}
    </div>
  </section>
{/if}

{#snippet utc(value: string)}
  <time datetime={value} title={value}>{formatDateTime(locale, timeZone, value)}</time>
{/snippet}

{#snippet exportScope(arn: string)}
  <span class="export-name" title={arn}>
    <bdi aria-hidden="true">{exportName(arn)}</bdi>
    <bdi class="visually-hidden">{arn}</bdi>
  </span>
{/snippet}

<style>
  .month-filter,
  .result-body {
    padding: 1rem;
  }

  .month-filter legend {
    margin-block-end: 0.5rem;
    color: var(--muted);
    font-size: 0.85rem;
    font-weight: 600;
  }

  .filter-fields,
  .selection-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 0.75rem;
  }

  .selection-actions {
    align-items: center;
    padding: 0.75rem 1rem;
    border-block-start: 1px solid var(--border);
  }

  .selection-actions p,
  .off-page-anchor p,
  .export-name,
  .month-heading p,
  .download-area p {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .off-page-anchor {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    border-block-start: 1px solid var(--border);
    overflow-wrap: anywhere;
  }

  .select-cell {
    inline-size: 1%;
    padding: 0;
    padding-inline-start: 0.5rem;
  }

  .batch-option {
    display: grid;
    inline-size: 44px;
    min-block-size: 44px;
    place-items: center;
    cursor: pointer;
  }

  .candidate-table tbody th {
    min-inline-size: 0;
  }

  .candidate-table thead th {
    white-space: normal;
  }

  .execution {
    overflow-wrap: anywhere;
  }

  .export-name {
    display: block;
  }

  .export-arn {
    grid-column: 1 / -1;
  }

  .issue-details {
    margin-block-start: 0.5rem;
    padding-inline-start: 1rem;
    list-style: disc;
    overflow-wrap: anywhere;
  }

  .preview-month,
  .download-area {
    border-block-start: 1px solid var(--border);
  }

  .month-heading {
    display: grid;
    gap: 0.25rem;
    padding: 0.75rem 1rem;
    overflow-wrap: anywhere;
  }

  .download-area {
    display: grid;
    justify-items: start;
    gap: 0.75rem;
  }

  .amount {
    text-align: end;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  @media (width <= 36rem) {
    .filter-fields .field {
      flex: 1 1 9rem;
      min-inline-size: 0;
    }

    .candidate-table th,
    .candidate-table td:not(.select-cell) {
      padding-inline: 0.5rem;
    }
  }
</style>
