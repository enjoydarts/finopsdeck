<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatDateTime, t, type Locale } from '$lib/i18n';
  import type { PageData } from './$types';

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
  const comparisonId = 'gcp-billing-month-comparison';
  const batchHeading = 'gcp-billing-batch';
  const monthFormatter = $derived(new Intl.DateTimeFormat(locale, {
    timeZone, calendar: 'gregory', year: 'numeric', month: 'long'
  }));
  const axes = [
    ['gross', 'gcpBilling.gross'],
    ['credits', 'gcpBilling.credits'],
    ['net', 'gcpBilling.net']
  ] as const;
  const costTypes = {
    regular: 'gcpBilling.regular',
    tax: 'gcpBilling.tax',
    adjustment: 'gcpBilling.adjustment',
    rounding_error: 'gcpBilling.rounding'
  } as const;
  const gapLabels = {
    current: 'gcpBilling.comparisonCurrentMissing',
    previous: 'gcpBilling.comparisonPreviousMissing',
    inconsistent: 'gcpBilling.comparisonInconsistent'
  } as const;

  function batchHref(id: string, rowPage = 1, compare = false) {
    const query = new URLSearchParams({ batch: id });
    if (before) query.set('before', before);
    if (rowPage > 1) query.set('page', String(rowPage));
    if (compare) query.set('compare', '1');
    return '?' + query + '#' + (compare ? comparisonId : batchHeading);
  }
</script>

{#snippet invoiceMonth(month: string)}
  {@const value = month.slice(0, 4) + '-' + month.slice(4)}
  <time datetime={value}>{monthFormatter.format(new Date(value + '-01T00:00:00Z'))}</time>
{/snippet}

{#snippet snapshot(revision: { id: string; capturedAt: string })}
  <a href={batchHref(revision.id, revision.id === batchId ? page : 1)}>
    <time datetime={revision.capturedAt} title={revision.capturedAt}>
      {formatDateTime(locale, timeZone, revision.capturedAt)}
    </time>
  </a>
{/snippet}

{#if open}
  <section class="month-comparison" id={comparisonId} aria-labelledby={comparisonId + '-title'}
    data-gcp-billing-month-comparison>
    <div class="comparison-heading">
      <div>
        <h3 id={comparisonId + '-title'}>{t(locale, 'gcpBilling.comparisonTitle')}</h3>
        <p>{t(locale, 'gcpBilling.comparisonBasis')}</p>
      </div>
      <a class="button button-secondary" href={batchHref(batchId, page)}>{t(locale, 'gcpBilling.comparisonHide')}</a>
    </div>
    {#if comparison}
      <div class="comparison-scope">
        <dl class="comparison-revision">
          <div>
            <dt>{t(locale, 'costChanges.current')}</dt>
            <dd>{@render invoiceMonth(comparison.current.invoiceMonth)}</dd>
          </div>
          <div>
            <dt>{t(locale, 'gcpBilling.capturedAt')}</dt>
            <dd>{@render snapshot(comparison.current)}</dd>
          </div>
        </dl>
        <dl class="comparison-revision">
          <div>
            <dt>{t(locale, 'costChanges.previous')}</dt>
            <dd>{@render invoiceMonth(comparison.previousMonth)}</dd>
          </div>
          {#if comparison.previous}
            <div>
              <dt>{t(locale, 'gcpBilling.capturedAt')}</dt>
              <dd>{@render snapshot(comparison.previous)}</dd>
            </div>
          {/if}
        </dl>
      </div>
      {#if comparison.previous}
        {#each comparison.comparisons as row (row.currency)}
          {@const heading = comparisonId + '-' + row.currency}
          <section class="currency-comparison" aria-labelledby={heading} data-gcp-billing-month-comparison-currency={row.currency}>
            <h4 id={heading}><bdi>{row.currency}</bdi></h4>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
            <div class="table-scroll" role="region" aria-labelledby={heading} tabindex="0">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t(locale, 'gcpBilling.comparisonMeasure')}</th>
                    <th scope="col" class="numeric-value">{t(locale, 'costChanges.current')}</th>
                    <th scope="col" class="numeric-value">{t(locale, 'costChanges.previous')}</th>
                    <th scope="col" class="numeric-value">{t(locale, 'metric.delta')}</th>
                  </tr>
                </thead>
                <tbody>
                  {#each axes as [axis, label] (axis)}
                    <tr data-gcp-billing-month-comparison-axis={axis}>
                      <th scope="row">{t(locale, label)}</th>
                      <td class="numeric-value"><bdi>{formatAlertValue(locale, row[axis].current, row.currency, 'money')}</bdi></td>
                      <td class="numeric-value"><bdi>{formatAlertValue(locale, row[axis].previous, row.currency, 'money')}</bdi></td>
                      <td class="numeric-value"><bdi>{formatAlertValue(locale, row[axis].delta, row.currency, 'money')}</bdi></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
            {#if row.costTypes.length}
              <details class="disclosure currency-detail">
                <summary id={heading + '-cost-types'}>{t(locale, 'gcpBilling.comparisonCostTypeChanges')}</summary>
                <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
                <div class="table-scroll" role="region" aria-labelledby={heading + '-cost-types'} tabindex="0">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">{t(locale, 'gcpBilling.costType')}</th>
                        {#each axes as [axis, label] (axis)}
                          <th scope="col" class="numeric-value">{t(locale, label)}</th>
                        {/each}
                      </tr>
                    </thead>
                    <tbody>
                      {#each row.costTypes as charge (charge.costType)}
                        <tr>
                          <th scope="row">{t(locale, costTypes[charge.costType])}</th>
                          {#each axes as [axis] (axis)}
                            <td class="numeric-value"><bdi>{formatAlertValue(locale, charge[axis].delta, row.currency, 'money')}</bdi></td>
                          {/each}
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                </div>
              </details>
            {/if}
          </section>
        {/each}
        {#if comparison.gaps.length}
          <h4 id={comparisonId + '-gaps'}>{t(locale, 'common.unavailable')}</h4>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
          <div class="table-scroll" role="region" aria-labelledby={comparisonId + '-gaps'} tabindex="0">
            <table>
              <thead>
                <tr>
                  <th scope="col">{t(locale, 'common.currency')}</th>
                  <th scope="col">{t(locale, 'common.status')}</th>
                </tr>
              </thead>
              <tbody>
                {#each comparison.gaps as gap (gap.currency)}
                  <tr data-gcp-billing-month-comparison-gap={gap.currency}>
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
        <p class="comparison-note">{t(locale, 'gcpBilling.comparisonNoPrevious')}</p>
      {/if}
    {:else}
      <p class="comparison-note">{t(locale, 'gcpBilling.comparisonUnavailable')}</p>
    {/if}
  </section>
{:else}
  <div class="comparison-action">
    <a class="button button-secondary" href={batchHref(batchId, page, true)}>{t(locale, 'gcpBilling.comparisonAction')}</a>
  </div>
{/if}

<style>
  .comparison-action,
  .month-comparison {
    padding: 1rem;
    border-block-start: 1px solid var(--border);
  }

  .month-comparison,
  .currency-comparison {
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
