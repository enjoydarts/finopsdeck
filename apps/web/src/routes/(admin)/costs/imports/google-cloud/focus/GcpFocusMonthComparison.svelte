<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatDateTime, formatNumber, t, type Locale, type PlainMessageKey } from '$lib/i18n';
  import type { PageData } from './$types';

  type Comparison = NonNullable<PageData['monthComparison']>;
  type Capture = Comparison['current'];
  type Change = Comparison['comparisons'][number]['billed'];

  interface Props {
    locale: Locale;
    batchId: string;
    before: string | null;
    page: number;
    open: boolean;
    comparison: PageData['monthComparison'];
  }

  let { locale, batchId, before, page, open, comparison }: Props = $props();

  const timeZone = 'UTC';
  const comparisonId = 'gcp-focus-month-comparison';
  const batchHeading = 'gcp-focus-batch';
  const monthFormatter = $derived(new Intl.DateTimeFormat(locale, {
    timeZone, calendar: 'gregory', year: 'numeric', month: 'long'
  }));
  const axes = [
    ['billed', 'providerDashboard.billed'],
    ['effective', 'providerDashboard.effective'],
    ['contracted', 'providerDashboard.contracted'],
    ['list', 'providerDashboard.list']
  ] as const;
  const dimensions = [
    ['categories', 'azureFocus.comparisonByCategory'],
    ['services', 'costChanges.services'],
    ['resources', 'costChanges.resources'],
    ['projects', 'gcpFocus.comparisonByProject']
  ] as const;
  const categories: Readonly<Record<string, PlainMessageKey>> = {
    Usage: 'usage.title',
    Tax: 'gcpBilling.tax',
    Adjustment: 'gcpBilling.adjustment',
    Correction: 'gcpFocus.correction'
  };
  const states = {
    current_open: 'gcpFocus.comparisonCurrentOpen',
    missing_previous: 'gcpFocus.comparisonNoPrevious',
    previous_open: 'gcpFocus.comparisonPreviousOpen',
    uncertain: 'gcpBilling.comparisonUnavailable',
    too_many_currencies: 'gcpFocus.comparisonTooManyCurrencies'
  } as const;
  const gapLabels = {
    current: 'gcpFocus.comparisonCurrentCurrencyMissing',
    previous: 'gcpFocus.comparisonPreviousCurrencyMissing'
  } as const;

  function batchHref(id: string, compare = false) {
    const query = new URLSearchParams({ batch: id });
    if (before) query.set('before', before);
    if (id === batchId && page > 1) query.set('page', String(page));
    if (compare) query.set('compare', '1');
    return '?' + query + '#' + (compare ? comparisonId : batchHeading);
  }
</script>

{#snippet capture(period: PlainMessageKey, month: string, saved: Capture | null)}
  {@const value = month.slice(0, 4) + '-' + month.slice(4)}
  <dl class="comparison-revision">
    <div>
      <dt>{t(locale, period)}</dt>
      <dd><time datetime={value}>{monthFormatter.format(new Date(value + '-01T00:00:00Z'))}</time></dd>
    </div>
    {#if saved}
      <div>
        <dt>{t(locale, 'gcpBilling.capturedAt')}</dt>
        <dd>
          <a href={batchHref(saved.id)}>
            <time datetime={saved.capturedAt} title={saved.capturedAt}>
              {formatDateTime(locale, timeZone, saved.capturedAt)}
            </time>
          </a>
        </dd>
      </div>
    {/if}
  </dl>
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

{#snippet amount(value: string | null, currency: string, empty: 'common.unknown' | 'common.unavailable')}
  <td class="numeric-value">
    {#if value === null}
      <span class="comparison-note">{t(locale, empty)}</span>
    {:else}
      <bdi>{formatAlertValue(locale, value, currency, 'money')}</bdi>
    {/if}
  </td>
{/snippet}

{#snippet amounts(change: Change, currency: string)}
  {@render amount(change.current, currency, 'common.unknown')}
  {@render amount(change.previous, currency, 'common.unknown')}
  {@render amount(change.delta, currency, 'common.unavailable')}
{/snippet}

{#if open}
  <section class="month-comparison" id={comparisonId} aria-labelledby={comparisonId + '-title'}
    data-gcp-focus-month-comparison data-gcp-focus-month-comparison-state={comparison?.state ?? 'unavailable'}>
    <div class="comparison-heading">
      <div>
        <h3 id={comparisonId + '-title'}>{t(locale, 'gcpFocus.comparisonTitle')}</h3>
        <p>{t(locale, 'gcpFocus.comparisonBasis')}</p>
      </div>
      <a class="button button-secondary" href={batchHref(batchId)}>{t(locale, 'gcpBilling.comparisonHide')}</a>
    </div>
    {#if comparison}
      <p class="comparison-note">{t(locale, 'invoiceImport.billingAccountId')} · <bdi>{comparison.accountId}</bdi></p>
      <div class="comparison-scope">
        {@render capture('costChanges.current', comparison.current.invoiceMonth, comparison.current)}
        {#if comparison.previousMonth}
          {@render capture('costChanges.previous', comparison.previousMonth, comparison.previous)}
        {/if}
      </div>
      {#if comparison.state === 'ready'}
        {#each comparison.comparisons as row (row.currency)}
          {@const heading = comparisonId + '-' + row.currency}
          <section class="currency-comparison" aria-labelledby={heading} data-gcp-focus-month-comparison-currency={row.currency}>
            <h4 id={heading}><bdi>{row.currency}</bdi></h4>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
            <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
              <table>
                {@render headings('azureFocus.comparisonMeasure')}
                <tbody>
                  {#each axes as [axis, label] (axis)}
                    <tr data-gcp-focus-month-comparison-axis={axis}
                      data-gcp-focus-month-comparison-axis-state={row[axis].delta === null ? 'unavailable' : 'ready'}>
                      <th scope="row">{t(locale, label)}</th>
                      {@render amounts(row[axis], row.currency)}
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
            {#if axes.some(([axis]) => row[axis].delta === null)}
              <p class="comparison-note">{t(locale, 'gcpFocus.costHelp')}</p>
            {/if}
            {#if dimensions.some(([dimension]) => row[dimension] !== null)}
              <div class="comparison-breakdowns">
                <div>
                  <h5>{t(locale, 'azureFocus.comparisonBreakdown')}</h5>
                  <p class="comparison-note">{t(locale, 'gcpFocus.comparisonDriverHelp')}</p>
                </div>
                {#each dimensions as [dimension, label] (dimension)}
                  {@const group = row[dimension]}
                  {#if group && (group.items.length || group.unattributed || group.other)}
                    <details class="disclosure currency-detail" data-gcp-focus-month-comparison-driver={dimension}>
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
                              <tr data-gcp-focus-month-comparison-unattributed={dimension}>
                                <th scope="row">{t(locale, 'costChanges.residual')}</th>
                                {@render amounts(group.unattributed, row.currency)}
                              </tr>
                            {/if}
                            {#if group.other}
                              <tr data-gcp-focus-month-comparison-other={dimension}>
                                <th scope="row">{t(locale, 'azureFocus.comparisonOther', {
                                  count: formatNumber(locale, group.other.count)
                                })}</th>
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
            {/if}
          </section>
        {/each}
        {#if comparison.gaps.length}
          <h4 id={comparisonId + '-gaps'}>{t(locale, 'common.unavailable')}</h4>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
          <div class="table-scroll" role="region" aria-labelledby={comparisonId + '-gaps'} tabindex="0">
            <table>
              <thead><tr>
                <th scope="col">{t(locale, 'common.currency')}</th>
                <th scope="col">{t(locale, 'common.status')}</th>
              </tr></thead>
              <tbody>
                {#each comparison.gaps as gap (gap.currency)}
                  <tr data-gcp-focus-month-comparison-gap={gap.currency}>
                    <th scope="row"><bdi>{gap.currency}</bdi></th>
                    <td>{t(locale, gapLabels[gap.missing])}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
        {#if !comparison.comparisons.length && !comparison.gaps.length}
          <p class="comparison-note">{t(locale, 'gcpBilling.comparisonUnavailable')}</p>
        {/if}
      {:else}
        <p class="comparison-note">{t(locale, states[comparison.state])}</p>
      {/if}
    {:else}
      <p class="comparison-note">{t(locale, 'gcpBilling.comparisonUnavailable')}</p>
    {/if}
  </section>
{:else}
  <div class="comparison-action">
    <a class="button button-secondary" href={batchHref(batchId, true)} data-sveltekit-preload-data="off">
      {t(locale, 'gcpFocus.comparisonAction')}
    </a>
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

  .currency-detail th {
    overflow-wrap: anywhere;
  }

  th.numeric-value {
    text-align: end;
  }

  .numeric-value {
    white-space: nowrap;
  }

  .currency-detail summary {
    min-block-size: 44px;
  }
</style>
