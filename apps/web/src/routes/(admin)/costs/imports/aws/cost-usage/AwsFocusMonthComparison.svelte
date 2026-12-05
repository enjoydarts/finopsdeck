<script lang="ts">
  import { formatDateTime, formatNumber, formatQuantity, t, type Locale, type PlainMessageKey } from '$lib/i18n';
  import type { PageProps } from './$types';

  type Comparison = NonNullable<NonNullable<PageProps['form']>['monthComparison']>;
  type Ready = Extract<Comparison, { state: 'ready' }>;
  type Change = Ready['comparisons'][number]['billed'];

  interface Props {
    locale: Locale;
    id: string;
    resultId: string;
    selectedIds: string[];
    candidates: PageProps['data']['candidates'];
    comparison: Comparison | undefined;
    action: string;
    monthLabel: (month: string) => string;
    formatCost: (value: string, signed?: boolean) => string;
    sourceHref: (batch: string) => string;
  }

  let { locale, id, resultId, selectedIds, candidates, comparison, action, monthLabel, formatCost, sourceHref }: Props = $props();

  const cliDocs = 'https://docs.aws.amazon.com/cli/latest/reference/bcm-data-exports/get-execution.html';
  const cliCommand = 'aws bcm-data-exports get-execution --export-arn <export-arn> --execution-id <execution-id> --output json > execution.json';
  const evidenceMaxBytes = 64 * 1024;
  const timeZone = 'UTC';
  const axes = [
    ['billed', 'providerDashboard.billed'],
    ['effective', 'providerDashboard.effective'],
    ['contracted', 'providerDashboard.contracted'],
    ['list', 'providerDashboard.list']
  ] as const;
  const dimensions = [
    ['categories', 'azureFocus.comparisonByCategory'],
    ['services', 'costChanges.services'],
    ['resources', 'costChanges.resources']
  ] as const;
  const categories: Readonly<Record<string, PlainMessageKey>> = {
    Usage: 'usage.title',
    Tax: 'gcpBilling.tax',
    Purchase: 'azureFocus.comparisonPurchase',
    Credit: 'azureFocus.comparisonCredit',
    Adjustment: 'gcpBilling.adjustment',
    Correction: 'gcpFocus.correction'
  };
  const errors = {
    selection: 'awsMonthComparison.selectTwo',
    unavailable: 'awsNativeExport.errorUnavailable',
    period: 'awsMonthComparison.errorPeriod',
    execution: 'awsMonthComparison.errorExecution',
    definition: 'awsMonthComparison.errorDefinition',
    scope: 'awsNativeExport.errorScope',
    archive: 'awsNativeExport.errorArchive'
  } as const;
  const gapLabels = {
    current: 'gcpFocus.comparisonCurrentCurrencyMissing',
    previous: 'gcpFocus.comparisonPreviousCurrencyMissing'
  } as const;
</script>

<section class="panel" {id} aria-labelledby={id + '-title'}>
  <header class="panel-heading">
    <div>
      <h2 id={id + '-title'}>{t(locale, 'awsMonthComparison.title')}</h2>
      <p>{t(locale, 'awsMonthComparison.basis')}</p>
    </div>
  </header>
  <div class="comparison-body">
    {#if selectedIds.length === 2}
      <ul class="comparison-sources">
        {#each selectedIds as batchId, index (batchId)}
          {@const candidate = candidates.find((item) => item.id === batchId)}
          <li>
            <a href={sourceHref(batchId)}>
              {#if candidate}
                <time datetime={candidate.billingMonth}>{monthLabel(candidate.billingMonth)}</time> ·
                <bdi>{candidate.executionId}</bdi>
              {:else}
                {t(locale, 'awsMonthComparison.selectedDelivery', { number: formatNumber(locale, index + 1) })}
              {/if}
            </a>
            {#if candidate}<small><bdi>{candidate.exportArn}</bdi></small>{/if}
          </li>
        {/each}
      </ul>
      <details class="disclosure">
        <summary>{t(locale, 'awsMonthComparison.prepareEvidence')}</summary>
        <div class="disclosure-body evidence-instructions">
          <p>{t(locale, 'awsMonthComparison.commandHelp')}</p>
          <pre><code>{cliCommand}</code></pre>
          <a href={cliDocs}>{t(locale, 'common.docs')}</a>
        </div>
      </details>
      <form method="POST" enctype="multipart/form-data" {action} class="stack-form"
        aria-describedby={id + '-file-help'} data-aws-focus-month-comparison-form>
        {#each selectedIds as batchId (batchId)}
          <input type="hidden" name="batch" value={batchId} />
        {/each}
        <p class="comparison-note" id={id + '-file-help'}>{t(locale, 'awsMonthComparison.fileHelp', {
          size: formatQuantity(locale, evidenceMaxBytes, 'bytes')
        })}</p>
        <div class="evidence-fields">
          {#each [1, 2] as fileNumber (fileNumber)}
            <label class="field">
              <span>{t(locale, 'awsMonthComparison.evidenceFile', { number: formatNumber(locale, fileNumber) })}</span>
              <input type="file" name="execution" accept=".json,application/json" required />
            </label>
          {/each}
        </div>
        <div><button class="button button-primary" type="submit">{t(locale, 'awsMonthComparison.compare')}</button></div>
      </form>
    {:else}
      <p class="comparison-note">{t(locale, 'awsMonthComparison.selectTwo')}</p>
    {/if}

    {#if comparison?.state === 'invalid'}
      <div id={resultId} class="feedback feedback-error" role="alert"
        data-aws-focus-month-comparison-state="invalid" data-aws-focus-month-comparison-reason={comparison.reason}>
        {t(locale, errors[comparison.reason])}
      </div>
    {:else if comparison?.state === 'ready'}
      <section id={resultId} class="comparison-result" aria-labelledby={id + '-result-title'}
        data-aws-focus-month-comparison-state="ready">
        <header class="comparison-result-heading">
          <h3 id={id + '-result-title'}>{t(locale, 'awsMonthComparison.resultTitle')}</h3>
          <p class="comparison-note">{t(locale, 'awsMonthComparison.snapshotHelp')}</p>
        </header>
        <p class="comparison-note">{t(locale, 'invoiceImport.billingAccountId')} ·
          <bdi>{comparison.billingAccountId ?? t(locale, 'common.unknown')}</bdi>
        </p>
        <div class="comparison-scope">
          {@render execution('costChanges.current', comparison.current)}
          {@render execution('costChanges.previous', comparison.previous)}
        </div>
        {#each comparison.comparisons as row (row.currency)}
          {@const heading = id + '-currency-' + row.currency}
          <section class="currency-comparison" aria-labelledby={heading} data-aws-focus-month-comparison-currency={row.currency}>
            <h4 id={heading}><bdi>{row.currency}</bdi></h4>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
            <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
              <table>
                {@render headings('azureFocus.comparisonMeasure')}
                <tbody>
                  {#each axes as [axis, label] (axis)}
                    <tr data-aws-focus-month-comparison-axis={axis}>
                      <th scope="row">{t(locale, label)}</th>
                      {@render amounts(row[axis])}
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
            {#if dimensions.some(([dimension]) => row[dimension].items.length || row[dimension].unattributed || row[dimension].other)}
              <div class="comparison-breakdowns">
                <div>
                  <h5>{t(locale, 'azureFocus.comparisonBreakdown')}</h5>
                  <p class="comparison-note">{t(locale, 'awsMonthComparison.driverHelp')}</p>
                </div>
                {#each dimensions as [dimension, label] (dimension)}
                  {@const group = row[dimension]}
                  {#if group.items.length || group.unattributed || group.other}
                    <details class="disclosure" data-aws-focus-month-comparison-driver={dimension}>
                      <summary id={heading + '-' + dimension}>{t(locale, label)}</summary>
                      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
                      <div class="table-scroll" role="region" aria-labelledby={heading + ' ' + heading + '-' + dimension} tabindex="0">
                        <table>
                          {@render headings('common.name')}
                          <tbody>
                            {#each group.items as item (item.id)}
                              {@const category = dimension === 'categories' && Object.hasOwn(categories, item.label) ? categories[item.label] : undefined}
                              <tr>
                                <th scope="row"><bdi>{category ? t(locale, category) : item.label}</bdi></th>
                                {@render amounts(item)}
                              </tr>
                            {/each}
                            {#if group.unattributed}
                              <tr data-aws-focus-month-comparison-unattributed={dimension}>
                                <th scope="row">{t(locale, 'costChanges.residual')}</th>
                                {@render amounts(group.unattributed)}
                              </tr>
                            {/if}
                            {#if group.other}
                              <tr data-aws-focus-month-comparison-other={dimension}>
                                <th scope="row">{t(locale, 'azureFocus.comparisonOther', {
                                  count: formatNumber(locale, group.other.count)
                                })}</th>
                                {@render amounts(group.other)}
                              </tr>
                            {/if}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  {/if}
                {/each}
              </div>
            {/if}
          </section>
        {/each}
        {#if comparison.gaps.length}
          <h4 id={id + '-gaps'}>{t(locale, 'common.unknown')}</h4>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
          <div class="table-scroll" role="region" aria-labelledby={id + '-gaps'} tabindex="0">
            <table>
              <thead><tr>
                <th scope="col">{t(locale, 'common.currency')}</th>
                <th scope="col">{t(locale, 'common.status')}</th>
              </tr></thead>
              <tbody>
                {#each comparison.gaps as gap (gap.currency)}
                  <tr data-aws-focus-month-comparison-gap={gap.currency}>
                    <th scope="row"><bdi>{gap.currency}</bdi></th>
                    <td>{t(locale, gapLabels[gap.missing])}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
        {#if !comparison.comparisons.length && !comparison.gaps.length}
          <p class="comparison-note">{t(locale, 'azureFocus.comparisonUnavailable')}</p>
        {/if}
      </section>
    {/if}
  </div>
</section>

{#snippet execution(period: PlainMessageKey, capture: Ready['current'])}
  <dl class="comparison-revision">
    <div>
      <dt>{t(locale, period)}</dt>
      <dd><time datetime={capture.billingMonth}>{monthLabel(capture.billingMonth)}</time></dd>
    </div>
    <div>
      <dt>{t(locale, 'awsFocus.executionId')}</dt>
      <dd><a href={sourceHref(capture.id)}><bdi>{capture.executionId}</bdi></a></dd>
    </div>
    <div>
      <dt>{t(locale, 'awsMonthComparison.executionTime')}</dt>
      <dd><time datetime={capture.executedAt} title={capture.executedAt}>
        {formatDateTime(locale, timeZone, capture.executedAt)}
      </time></dd>
    </div>
  </dl>
{/snippet}

{#snippet headings(first: PlainMessageKey)}
  <thead>
    <tr>
      <th scope="col">{t(locale, first)}</th>
      <th scope="col" class="amount">{t(locale, 'costChanges.current')}</th>
      <th scope="col" class="amount">{t(locale, 'costChanges.previous')}</th>
      <th scope="col" class="amount">{t(locale, 'metric.delta')}</th>
    </tr>
  </thead>
{/snippet}

{#snippet amounts(change: Change)}
  <td class="amount"><bdi>{formatCost(change.current)}</bdi></td>
  <td class="amount"><bdi>{formatCost(change.previous)}</bdi></td>
  <td class="amount"><bdi>{formatCost(change.delta, true)}</bdi></td>
{/snippet}

<style>
  .comparison-body,
  .comparison-result,
  .currency-comparison,
  .comparison-breakdowns,
  .evidence-instructions,
  .comparison-sources {
    display: grid;
    gap: 0.75rem;
    min-inline-size: 0;
  }

  .comparison-body {
    padding: 1rem;
  }

  .comparison-sources li {
    display: grid;
    gap: 0.25rem;
    justify-items: start;
    overflow-wrap: anywhere;
  }

  .comparison-sources small,
  .comparison-note {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .comparison-result {
    border-block-start: 1px solid var(--border);
    padding-block-start: 1rem;
  }

  .comparison-result-heading {
    display: grid;
    gap: 0.35rem;
  }

  .comparison-scope,
  .evidence-fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    gap: 0.75rem;
  }

  .comparison-revision {
    display: grid;
    align-content: start;
    gap: 0.55rem;
    margin: 0;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-muted);
    overflow-wrap: anywhere;
  }

  .comparison-revision dt {
    color: var(--muted);
    font-size: 0.8rem;
  }

  .comparison-revision dd {
    margin: 0.2rem 0 0;
  }

  .evidence-instructions pre {
    min-inline-size: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .evidence-instructions a {
    justify-self: start;
  }

  .amount {
    text-align: end;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .disclosure summary {
    min-block-size: 44px;
  }

  .disclosure th {
    overflow-wrap: anywhere;
  }
</style>
