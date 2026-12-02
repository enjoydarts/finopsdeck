<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t } from '$lib/i18n';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import { collectionError, lookup, metricUnit } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const locale = $derived(data.locale);
  const report = $derived(form?.report);
  const groupingLabels = { project_id: 'openaiCost.project', line_item: 'openaiCost.lineItem' } as const;
  const statusLabels = {
    matched: 'openaiCost.matched',
    different: 'openaiCost.different',
    'missing-total': 'openaiCost.missingTotal',
    'missing-breakdown': 'openaiCost.missingBreakdown'
  } as const;
  const errorLabels = {
    invalidRange: 'openaiCost.invalidRange',
    unavailable: 'openaiCost.unavailable',
    rate_limited: 'openaiCost.rateLimited',
    credentialsChanged: 'openaiCost.credentialsChanged'
  } as const;
  const quantityUnitAliases = {
    '1000_tokens': 'tokens',
    duration_seconds: 'seconds',
    duration_minutes: 'minutes',
    duration_hours: 'hours',
    gibibyte_hours: 'gib_hours'
  } as const;
  const chartSamples = $derived(Map.groupBy(report?.days.flatMap(({ day, currencies }) => currencies.flatMap(
    ({ currency, total }) => total === null ? [] : [{ currency, at: day, calendarDate: true, value: total }]
  )) ?? [], sample => sample.currency));

  function money(value: string | null, currency: string): string {
    return value === null ? t(locale, 'history.noData') : formatAlertValue(locale, value, currency, 'money');
  }

  function quantity(value: string, sourceUnit: string): string {
    const maximumFractionDigits = Math.max(3, value.split('.')[1]?.length ?? 0);
    const formatted = maximumFractionDigits > 100 ? value : formatNumber(locale, value, { maximumFractionDigits });
    const unit = metricUnit(locale, { unit: lookup(quantityUnitAliases, sourceUnit) ?? sourceUnit, currency: null });
    const scale = sourceUnit === '1000_tokens' ? ' × ' + formatNumber(locale, 1000) : '';
    return formatted + scale + ' ' + unit;
  }

  function errorMessage(code: string): string {
    const message = lookup(errorLabels, code);
    return message ? t(locale, message) : collectionError(locale, code);
  }
</script>

<svelte:head>
  <title>{t(locale, 'openaiCost.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={'/connections/' + encodeURIComponent(data.connection.id) + '?view=billing'}>
      {data.connection.label}
    </a>
    <h1 id="openai-cost-breakdown">{t(locale, 'openaiCost.title')}</h1>
    <p class="page-description">{t(locale, 'openaiCost.scope')}</p>
  </div>
</header>

<section class="panel form-panel panel-detail" aria-label={t(locale, 'openaiCost.fetch')}>
  <p id="openai-cost-range">{t(locale, 'openaiCost.range', { max: formatNumber(locale, data.maxDays) })}</p>
  <form class="filter-bar cost-form" method="POST" action="?/read" aria-describedby="openai-cost-range">
    <label class="field">
      <span>{t(locale, 'common.from')}</span>
      <input type="date" name="from" value={form?.input?.from ?? data.defaults.from} max={data.defaults.to} required disabled={!data.available} />
    </label>
    <label class="field">
      <span>{t(locale, 'common.to')}</span>
      <input type="date" name="to" value={form?.input?.to ?? data.defaults.to} max={data.defaults.to} required disabled={!data.available} />
    </label>
    <label class="field">
      <span>{t(locale, 'openaiCost.grouping')}</span>
      <select name="grouping" value={form?.input?.grouping ?? 'project_id'} disabled={!data.available}>
        {#each Object.entries(groupingLabels) as [grouping, key] (grouping)}
          <option value={grouping}>{t(locale, key)}</option>
        {/each}
      </select>
    </label>
    <button type="submit" class="button button-primary" disabled={!data.available}>{t(locale, 'openaiCost.fetch')}</button>
  </form>
  {#if form?.error}
    <p class="cost-error" role="alert" data-openai-cost-state="error">{errorMessage(form.error)}
      {#if 'retryAt' in form && typeof form.retryAt === 'number'}
        <span class="cost-retry">{t(locale, 'openaiCost.retryAfter', { when: formatDateTime(locale, 'UTC', form.retryAt) })}</span>
      {/if}
    </p>
  {:else if !data.available}
    <p role="status" data-openai-cost-state="unavailable">{t(locale, 'openaiCost.unavailable')}</p>
  {/if}
  <p>{t(locale, 'openaiCost.revisions')}
    <a href="https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs" target="_blank" rel="noreferrer">
      {t(locale, 'openaiCost.reference')}
    </a>
  </p>
</section>

{#if report}
  <section class="cost-report" aria-labelledby="openai-cost-result" data-openai-cost-report={report.breakdownError ? 'partial' : 'ready'}>
    <div class="panel form-panel report-summary">
      <h2 id="openai-cost-result">{t(locale, 'openaiCost.dailyCosts')}</h2>
      <p>
        <time datetime={report.from}>{formatCalendarDate(locale, report.from)}</time>
        <span aria-hidden="true"> – </span>
        <time datetime={report.to}>{formatCalendarDate(locale, report.to)}</time> <span>UTC</span>
        · {t(locale, groupingLabels[report.grouping])}
        · {t(locale, 'openaiCost.retrieved', { when: formatDateTime(locale, 'UTC', report.readAt) })}
      </p>
      <p>{t(locale, 'openaiCost.method')}</p>
      {#if report.breakdownError}
        <p class="cost-error" role="status" data-openai-cost-state="partial">
          {t(locale, 'openaiCost.breakdownFailed', { reason: collectionError(locale, report.breakdownError.code) })}
          {#if report.breakdownError.retryAt}
            <span class="cost-retry">{t(locale, 'openaiCost.retryAfter', { when: formatDateTime(locale, 'UTC', report.breakdownError.retryAt) })}</span>
          {/if}
        </p>
      {/if}
      {#each chartSamples as [currency, samples] (currency)}
        {@const chartLabel = t(locale, 'openaiCost.chart', { currency })}
        <MetricTimeSeries {locale} timeZone="UTC" label={chartLabel} disclosureLabel={chartLabel}
          mode="line" grain="daily" {samples}
          formatValue={(value) => money(value, currency)}
          formatAxisValue={(value) => formatNumber(locale, value, { maximumSignificantDigits: 3 })} />
      {/each}
    </div>

    {#each report.days as { day, currencies } (day)}
      {@const dayHeading = 'openai-cost-' + day}
      <section class="panel" aria-labelledby={dayHeading} data-openai-cost-day={day}>
        <header class="panel-heading">
          <h3 id={dayHeading}><time datetime={day}>{formatCalendarDate(locale, day)}</time> UTC</h3>
        </header>
        {#if !currencies.length}
          <p class="panel-empty" data-openai-cost-state="no-data">{t(locale, 'history.noData')}</p>
        {/if}
        {#each currencies as { currency, total, groupedTotal, difference, status, groups } (currency)}
          {@const currencyHeading = dayHeading + '-' + currency}
          {@const showQuantity = groups.some(group => group.quantity !== null && group.quantityUnit)}
          <section class="report-currency" aria-labelledby={currencyHeading} data-openai-cost-state={status}>
            <header class="currency-heading">
              <h4 id={currencyHeading}>{currency}</h4>
              <span>{t(locale, statusLabels[status])}</span>
            </header>
            <dl class="data-facts">
              <div><dt>{t(locale, 'openaiCost.total')}</dt><dd class="numeric-value">{money(total, currency)}</dd></div>
              <div><dt>{t(locale, 'openaiCost.groupedTotal')}</dt><dd class="numeric-value">{money(groupedTotal, currency)}</dd></div>
              <div><dt>{t(locale, 'openaiCost.difference')}</dt><dd class="numeric-value">{money(difference, currency)}</dd></div>
            </dl>
            {#if groups.length}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
              <div class="table-scroll" role="region" aria-labelledby={dayHeading + ' ' + currencyHeading} tabindex="0">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">{t(locale, groupingLabels[report.grouping])}</th>
                      <th scope="col" class="numeric-value">{t(locale, 'metric.cost')}</th>
                      {#if showQuantity}<th scope="col" class="numeric-value">{t(locale, 'openaiCost.quantity')}</th>{/if}
                    </tr>
                  </thead>
                  <tbody>
                    {#each groups as group (group)}
                      <tr>
                        <th scope="row" class="group-name"><bdi>{group.name ?? t(locale, 'openaiCost.unassigned')}</bdi></th>
                        <td class="numeric-value">{money(group.amount, currency)}</td>
                        {#if showQuantity}
                          <td class="numeric-value">
                            {#if group.quantity !== null && group.quantityUnit}
                              <bdi title={group.quantityUnit}>{quantity(group.quantity, group.quantityUnit)}</bdi>
                            {:else}
                              {t(locale, 'history.noData')}
                            {/if}
                          </td>
                        {/if}
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {/if}
          </section>
        {/each}
      </section>
    {/each}
  </section>
{/if}

<style>
  .cost-form { margin-block: .75rem; padding: 0; }
  .cost-form > .field { min-inline-size: min(100%, 9rem); }
  .cost-error { color: var(--danger); }
  .cost-retry { display: block; }
  .cost-report { display: grid; gap: .8rem; min-inline-size: 0; }
  .cost-report > *, .report-currency { min-inline-size: 0; }
  .report-summary p { margin-block-start: .4rem; }
  .report-currency { border-block-start: 1px solid var(--border); }
  .currency-heading {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: .35rem .75rem;
    padding: .75rem 1.15rem 0;
  }
  .currency-heading span { color: var(--text-muted); }
  .data-facts dd, .group-name { overflow-wrap: anywhere; }
  .group-name { min-inline-size: 7rem; white-space: normal; }
</style>
