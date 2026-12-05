<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale, type PlainMessageKey } from '$lib/i18n';
  import type { PageData } from './$types';

  type Comparison = NonNullable<PageData['monthComparison']>;
  type Partition = Comparison['comparisons'][number];
  type Change = Partition['billed'];

  interface Props {
    locale: Locale;
    id: string;
    open: boolean;
    comparison: PageData['monthComparison'];
    costColumns: readonly (readonly ['billed' | 'effective' | 'contracted' | 'list', PlainMessageKey])[];
    toggleHref: string;
    previousHref: string | null;
  }

  let { locale, id, open, comparison, costColumns, toggleHref, previousHref }: Props = $props();

  const timeZone = 'UTC';
  const dimensions = [
    ['categories', 'azureFocus.comparisonByCategory'],
    ['services', 'costChanges.services'],
    ['resources', 'costChanges.resources']
  ] as const;
  const categories: Readonly<Record<string, PlainMessageKey>> = {
    Usage: 'usage.title',
    Purchase: 'azureFocus.comparisonPurchase',
    Tax: 'gcpBilling.tax',
    Credit: 'azureFocus.comparisonCredit',
    Adjustment: 'gcpBilling.adjustment',
    Correction: 'gcpFocus.correction'
  };
  const states = {
    ineligible: 'azureFocus.comparisonIneligible',
    missing_previous: 'azureFocus.comparisonNoPrevious',
    different_export: 'azureFocus.comparisonDifferentExport',
    too_many_partitions: 'azureFocus.comparisonTooMany'
  } as const;
  const gapLabels = {
    current: 'azureFocus.comparisonMissingCurrent',
    previous: 'azureFocus.comparisonMissingPrevious'
  } as const;

  function previousRange(periodStart: string) {
    const end = new Date(periodStart);
    end.setUTCDate(0);
    const until = end.toISOString().slice(0, 10);
    end.setUTCDate(1);
    return { start: end.toISOString().slice(0, 10), end: until };
  }
</script>

{#snippet range(from: string, to: string)}
  <time datetime={from.slice(0, 10)}>{formatCalendarDate(locale, from)}</time>
  {#if from.slice(0, 10) !== to.slice(0, 10)}
    <span>–</span>
    <time datetime={to.slice(0, 10)}>{formatCalendarDate(locale, to)}</time>
  {/if}
  <span>{timeZone}</span>
{/snippet}

{#snippet timestamp(value: string)}
  <time datetime={value} title={value}>{formatDateTime(locale, timeZone, value)}</time>
{/snippet}

{#snippet headings(first: PlainMessageKey)}
  <thead>
    <tr>
      <th scope="col">{t(locale, first)}</th>
      <th scope="col" class="numeric-value">{t(locale, 'costChanges.current')}</th>
      <th scope="col" class="numeric-value">{t(locale, 'costChanges.previous')}</th>
      <th scope="col" class="numeric-value">{t(locale, 'metric.delta')}</th>
    </tr>
  </thead>
{/snippet}

{#snippet amounts(change: Change, currency: string)}
  <td class="numeric-value"><bdi>{formatAlertValue(locale, change.current, currency, 'money')}</bdi></td>
  <td class="numeric-value"><bdi>{formatAlertValue(locale, change.previous, currency, 'money')}</bdi></td>
  <td class="numeric-value"><bdi>{formatAlertValue(locale, change.delta, currency, 'money')}</bdi></td>
{/snippet}

{#if open}
  <section class="month-comparison" {id} aria-labelledby={id + '-title'}
    data-azure-focus-month-comparison data-azure-focus-month-comparison-state={comparison?.state ?? 'unavailable'}>
    <div class="comparison-heading">
      <div>
        <h3 id={id + '-title'}>{t(locale, 'azureFocus.comparisonTitle')}</h3>
        <p>{t(locale, 'azureFocus.comparisonBasis')}</p>
      </div>
      <a class="button button-secondary" href={toggleHref}>{t(locale, 'azureFocus.comparisonHide')}</a>
    </div>
    {#if comparison}
      <div class="comparison-scope">
        <dl class="comparison-revision">
          <div>
            <dt>{t(locale, 'costChanges.current')}</dt>
            <dd>{@render range(comparison.current.periodStart, comparison.current.periodEnd)}</dd>
          </div>
          <div>
            <dt>{t(locale, 'azureFocus.submittedAt')} · {timeZone}</dt>
            <dd>{@render timestamp(comparison.current.deliveredAt)}</dd>
          </div>
        </dl>
        {#if comparison.previous}
          {@const previous = comparison.previous}
          <dl class="comparison-revision">
            <div>
              <dt>{t(locale, 'costChanges.previous')}</dt>
              <dd>{@render range(previous.periodStart, previous.periodEnd)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'azureFocus.submittedAt')} · {timeZone}</dt>
              <dd>
                {#if previousHref}
                  <a href={previousHref}>{@render timestamp(previous.deliveredAt)}</a>
                {:else}
                  {@render timestamp(previous.deliveredAt)}
                {/if}
              </dd>
            </div>
          </dl>
        {:else if comparison.state === 'missing_previous'}
          {@const previous = previousRange(comparison.current.periodStart)}
          <dl class="comparison-revision">
            <div>
              <dt>{t(locale, 'costChanges.previous')}</dt>
              <dd>{@render range(previous.start, previous.end)}</dd>
            </div>
          </dl>
        {/if}
      </div>
      {#if comparison.state !== 'ready'}
        <p class="comparison-note">{t(locale, states[comparison.state])}</p>
      {:else}
        {#each comparison.comparisons as row, index (JSON.stringify([row.billingAccountId, row.currency]))}
          {@const heading = id + '-partition-' + index}
          <section class="currency-comparison" aria-labelledby={heading}
            data-azure-focus-month-comparison-currency={row.currency}
            data-azure-focus-month-comparison-billing-account={row.billingAccountId}>
            <h4 id={heading}>
              {t(locale, 'invoiceImport.billingAccountId')} <bdi>{row.billingAccountId}</bdi> · <bdi>{row.currency}</bdi>
            </h4>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
            <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
              <table>
                {@render headings('azureFocus.comparisonMeasure')}
                <tbody>
                  {#each costColumns as [field, label] (field)}
                    <tr data-azure-focus-month-comparison-axis={field}>
                      <th scope="row">{t(locale, label)}</th>
                      {@render amounts(row[field], row.currency)}
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
            <div class="comparison-breakdowns">
              <h5>{t(locale, 'azureFocus.comparisonBreakdown')}</h5>
              {#each dimensions as [dimension, label] (dimension)}
                {@const group = row[dimension]}
                {#if group.items.length || group.unattributed || group.other}
                  <details class="disclosure currency-detail">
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
                              {@render amounts(item, row.currency)}
                            </tr>
                          {/each}
                          {#if group.unattributed}
                            <tr>
                              <th scope="row">{t(locale, 'costChanges.residual')}</th>
                              {@render amounts(group.unattributed, row.currency)}
                            </tr>
                          {/if}
                          {#if group.other}
                            <tr data-azure-focus-month-comparison-other={dimension}>
                              <th scope="row">{t(locale, 'azureFocus.comparisonOther', { count: formatNumber(locale, group.other.count) })}</th>
                              {@render amounts(group.other, row.currency)}
                            </tr>
                          {/if}
                        </tbody>
                      </table>
                    </div>
                  </details>
                {/if}
              {/each}
            </div>
          </section>
        {/each}
        {#if comparison.gaps.length}
          <h4 id={id + '-gaps'}>{t(locale, 'common.unavailable')}</h4>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
          <div class="table-scroll" role="region" aria-labelledby={id + '-gaps'} tabindex="0">
            <table>
              <thead>
                <tr>
                  <th scope="col">{t(locale, 'invoiceImport.billingAccountId')}</th>
                  <th scope="col">{t(locale, 'common.currency')}</th>
                  <th scope="col">{t(locale, 'common.status')}</th>
                </tr>
              </thead>
              <tbody>
                {#each comparison.gaps as gap (JSON.stringify([gap.billingAccountId, gap.currency]))}
                  <tr data-azure-focus-month-comparison-gap={gap.currency}>
                    <th scope="row"><bdi>{gap.billingAccountId}</bdi></th>
                    <td><bdi>{gap.currency}</bdi></td>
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
      {/if}
    {:else}
      <p class="comparison-note">{t(locale, 'azureFocus.comparisonUnavailable')}</p>
    {/if}
  </section>
{:else}
  <div class="comparison-action">
    <a class="button button-secondary" href={toggleHref}>{t(locale, 'azureFocus.comparisonAction')}</a>
  </div>
{/if}

<style>
  .comparison-action,
  .month-comparison {
    padding: 1rem;
    border-block-start: 1px solid var(--border);
  }

  .month-comparison,
  .currency-comparison,
  .comparison-breakdowns {
    display: grid;
    gap: 0.75rem;
    min-inline-size: 0;
  }

  .currency-comparison h4,
  .currency-detail th {
    overflow-wrap: anywhere;
  }

  .comparison-heading {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: start;
    gap: 0.75rem 1rem;
  }

  .comparison-heading p,
  .comparison-note {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .comparison-heading p {
    margin-block-start: 0.35rem;
  }

  .comparison-scope {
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
  }

  .comparison-revision dt {
    color: var(--muted);
    font-size: 0.8rem;
  }

  .comparison-revision dd {
    margin: 0.2rem 0 0;
  }

  th.numeric-value {
    text-align: end;
  }

  .numeric-value {
    white-space: nowrap;
  }

  .comparison-action a,
  .comparison-heading a,
  .currency-detail summary {
    min-block-size: 44px;
  }
</style>
