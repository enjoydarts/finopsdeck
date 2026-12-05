<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t } from '$lib/i18n';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import { collectionError, lookup, metricUnit } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const locale = $derived(data.locale);
  const archive = $derived(form?.report ? null : data.archive);
  const report = $derived(form?.report ?? archive?.report);
  const comparison = $derived(form?.comparison ?? archive?.comparison);
  const savedReconciliation = $derived(form?.savedReconciliation ?? archive?.savedReconciliation);
  const archiveState = $derived(form?.archiveState);
  const comparisonDays = [1, 7, 14] as const;
  const archiveStateLabels = {
    saved: 'openaiCost.archiveSaved',
    no_match: 'openaiCost.archiveNoMatch',
    too_large: 'openaiCost.archiveTooLarge',
    unavailable: 'openaiCost.archiveUnavailable'
  } as const;
  const groupingLabels = {
    project_id: 'openaiCost.project',
    line_item: 'openaiCost.lineItem',
    api_source: 'openaiCost.apiSource',
    completion_window: 'openaiCost.completionWindow'
  } as const;
  const sourceLabels = { agents_api: 'openaiCost.agentsApi', unlabeled: 'openaiCost.unlabeledSource' } as const;
  const completionWindowHours = { '2h': 2, '8h': 8 } as const;
  const statusLabels = {
    matched: 'openaiCost.matched',
    different: 'openaiCost.different',
    'missing-total': 'openaiCost.missingTotal',
    'missing-breakdown': 'openaiCost.missingBreakdown'
  } as const;
  const savedStatusLabels = {
    matched: 'openaiCost.matched',
    different: 'openaiCost.different',
    'missing-saved': 'openaiCost.missingSaved',
    'missing-live': 'openaiCost.missingLive'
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
  const sourceSamples = $derived(Map.groupBy(report?.grouping === 'api_source' ? report.days.flatMap(({ day,currencies }) =>
    currencies.flatMap(({ currency,status,groups }) => status === 'matched' ? groups.map(({name,amount}) =>
      ({ name,currency,at:day,calendarDate:true,value:amount })) : [])) : [], sample => JSON.stringify([sample.currency,sample.name])));

  function groupName(name: string | null): string {
    const sourceLabel = report?.grouping === 'api_source' && name !== null ? lookup(sourceLabels,name) : undefined;
    if (sourceLabel) return t(locale,sourceLabel);
    if (report?.grouping === 'completion_window' && name !== null) {
      if (name === 'unlabeled') return t(locale, 'openaiCost.unlabeledWindow');
      const hours = lookup(completionWindowHours, name);
      if (hours !== undefined) return formatNumber(locale, hours, { style: 'unit', unit: 'hour', unitDisplay: 'long' });
    }
    return name ?? t(locale,'openaiCost.unassigned');
  }

  function money(value: string | null, currency: string): string {
    return value === null ? t(locale, 'history.noData') : formatAlertValue(locale, value, currency, 'money');
  }

  function change(value: string | null, currency: string): string {
    const formatted = money(value, currency);
    return value === null || value === '0' || value.startsWith('-') ? formatted : '+' + formatted;
  }

  function quantityNumber(value: string): string {
    const maximumFractionDigits = Math.max(3, value.split('.')[1]?.length ?? 0);
    return maximumFractionDigits > 100 ? value : formatNumber(locale, value, { maximumFractionDigits });
  }

  function quantityUnit(sourceUnit: string): string {
    return metricUnit(locale, { unit: lookup(quantityUnitAliases, sourceUnit) ?? sourceUnit, currency: null });
  }

  function quantity(value: string, sourceUnit: string): string {
    const scale = sourceUnit === '1000_tokens' ? ' × ' + formatNumber(locale, 1000) : '';
    return quantityNumber(value) + scale + ' ' + quantityUnit(sourceUnit);
  }

  function errorMessage(code: string): string {
    const message = lookup(errorLabels, code);
    return message ? t(locale, message) : collectionError(locale, code);
  }

  function archiveHref(id: string, days = 1): string {
    return '?' + new URLSearchParams({ archive: id, comparisonDays: String(days) });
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
    <label class="field">
      <span>{t(locale, 'openaiCost.comparisonDays')}</span>
      <select name="comparisonDays" value={form?.input?.comparisonDays ?? 1} disabled={!data.available}>
        {#each comparisonDays as days (days)}
          <option value={days}>{formatNumber(locale, days)}</option>
        {/each}
      </select>
    </label>
    <button type="submit" class="button button-primary" disabled={!data.available}>{t(locale, 'openaiCost.fetch')}</button>
    <button type="submit" name="saveArchive" value="yes" class="button button-secondary"
      disabled={!data.available || data.archiveListUnavailable}
      aria-describedby="openai-archive-retention">
      {t(locale, 'openaiCost.fetchAndArchive')}
    </button>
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
  {#if archiveState}
    <p role="status" data-openai-archive-state={archiveState.state}>
      {t(locale, archiveStateLabels[archiveState.state])}
      {#if archiveState.state === 'saved'}
        <a href={archiveHref(archiveState.archiveId, form?.input?.comparisonDays) + '#openai-cost-result'}>
          {t(locale, 'openaiCost.archiveOpen')}
        </a>
      {/if}
    </p>
  {/if}
  <p>{t(locale, 'openaiCost.revisions')}
    <a href="https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs" target="_blank" rel="noreferrer">
      {t(locale, 'openaiCost.reference')}
    </a>
  </p>
</section>

{#snippet comparisonDates({ from, to }: { from: string; to: string })}
  <time datetime={from}>{formatCalendarDate(locale, from)}</time>
  {#if to !== from}
    <span aria-hidden="true"> – </span>
    <time datetime={to}>{formatCalendarDate(locale, to)}</time>
  {/if}
  <span>UTC</span>
{/snippet}

<section class="panel archive-panel" aria-labelledby="openai-archives"
  data-openai-archive-list={data.archiveListUnavailable ? 'unavailable' : 'ready'}>
  <header class="panel-heading">
    <div>
      <h2 id="openai-archives">{t(locale, 'openaiCost.archiveHistory')}</h2>
      <p>{t(locale, 'openaiCost.archiveNoRequest')}</p>
      <p id="openai-archive-retention">{t(locale, 'openaiCost.archiveRetention')}</p>
    </div>
  </header>
  {#if data.archiveListUnavailable}
    <p class="panel-empty" role="status">{t(locale, 'common.unavailable')}</p>
  {:else if data.archives.length}
    <ul class="archive-list">
      {#each data.archives as summary (summary.id)}
        <li>
          <a class="archive-entry" href={archiveHref(summary.id, archive?.comparisonDays) + '#openai-cost-result'}
            aria-current={archive?.summary.id === summary.id ? 'page' : undefined}>
            <span class="archive-entry-title">
              {@render comparisonDates(summary)}
              <span aria-hidden="true"> · </span>
              {t(locale, groupingLabels[summary.grouping])}
            </span>
            <span class="archive-entry-details">
              <span>{t(locale, 'openaiCost.archiveCaptured')} <time datetime={summary.readAt}>{formatDateTime(locale, 'UTC', summary.readAt)}</time></span>
              <span>{t(locale, 'openaiCost.archiveMatchedPairs')} <b>{formatNumber(locale, summary.matchedCount)}</b></span>
            </span>
          </a>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="panel-empty">{t(locale, 'openaiCost.archiveEmpty')}</p>
  {/if}
</section>

{#if report}
  <section class="cost-report" aria-labelledby="openai-cost-result" data-openai-archive-view={archive?.summary.id}
    data-openai-cost-report={report.breakdownError ? 'partial' : 'ready'}>
    <div class="panel form-panel report-summary">
      <h2 id="openai-cost-result">{t(locale, 'openaiCost.dailyCosts')}</h2>
      {#if archive}
        <span class="tag tag-neutral">{t(locale, 'openaiCost.archiveBadge')}</span>
      {/if}
      <p>
        <time datetime={report.from}>{formatCalendarDate(locale, report.from)}</time>
        <span aria-hidden="true"> – </span>
        <time datetime={report.to}>{formatCalendarDate(locale, report.to)}</time> <span>UTC</span>
        · {t(locale, groupingLabels[report.grouping])}
        · {#if archive}
          {t(locale, 'openaiCost.archiveCaptured')} <time datetime={archive.summary.readAt}>{formatDateTime(locale, 'UTC', archive.summary.readAt)}</time>
        {:else}
          {t(locale, 'openaiCost.retrieved', { when: formatDateTime(locale, 'UTC', report.readAt) })}
        {/if}
      </p>
      {#if archive}
        <p>{t(locale, 'openaiCost.archiveExact')}</p>
      {/if}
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
      {#if report.grouping === 'api_source'}
        <p>{t(locale,'openaiCost.apiSourceHelp')}</p>
        {#each sourceSamples as [key,samples] (key)}
          {@const {name,currency} = samples[0]!}
          {@const chartLabel = groupName(name) + ' · ' + currency}
          <MetricTimeSeries {locale} timeZone="UTC" label={chartLabel} disclosureLabel={chartLabel}
            mode="bar" grain="daily" {samples}
            formatValue={(value) => money(value,currency)}
            formatAxisValue={(value) => formatNumber(locale,value,{maximumSignificantDigits:3})} />
        {/each}
      {:else if report.grouping === 'completion_window' && !archive}
        <p>{t(locale, 'openaiCost.completionWindowHelp')}</p>
      {/if}
    </div>

    {#if comparison}
      <section class="panel" aria-labelledby="openai-cost-comparison"
        data-openai-cost-comparison={comparison.state}>
        <header class="panel-heading">
          <h2 id="openai-cost-comparison">{t(locale, 'costChanges.title')}</h2>
        </header>
        {#if archive}
          <nav class="archive-periods" aria-labelledby="openai-archive-periods">
            <span id="openai-archive-periods">{t(locale, 'openaiCost.comparisonDays')}</span>
            {#each comparisonDays as days (days)}
              <a class={['button', archive.comparisonDays === days ? 'button-primary' : 'button-secondary']}
                aria-current={archive.comparisonDays === days ? 'true' : undefined}
                href={archiveHref(archive.summary.id, days) + '#openai-cost-comparison'}>{formatNumber(locale, days)}</a>
            {/each}
          </nav>
        {/if}
        {#if comparison.previous && comparison.current}
          <dl class="data-facts">
            <div>
              <dt>{t(locale, 'costChanges.previous')}</dt>
              <dd>{@render comparisonDates(comparison.previous)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'costChanges.current')}</dt>
              <dd>{@render comparisonDates(comparison.current)}</dd>
            </div>
          </dl>
        {/if}
        {#if comparison.state === 'insufficient_range'}
          <p class="panel-empty">{t(locale, archive ? 'openaiCost.archiveRangeTooShort' : 'openaiCost.comparisonRangeTooShort')}</p>
        {:else if comparison.state === 'too_many'}
          <p class="panel-empty">{t(locale, 'costChanges.tooMany')}</p>
        {:else if !comparison.series.length}
          <p class="panel-empty">{t(locale, 'history.noData')}</p>
        {/if}
        {#each comparison.series as series (series.currency)}
          {@const { currency } = series}
          {@const currencyHeading = 'openai-cost-comparison-' + currency}
          {@const driverHeading = currencyHeading + '-drivers'}
          {@const driverGroups = report.grouping === 'line_item' ? series.groups.flatMap(group =>
            group.quantityDrivers ? [{ group, drivers: group.quantityDrivers }] : []) : []}
          <section class="report-currency" aria-labelledby={currencyHeading}
            data-openai-cost-comparison-currency={currency} data-openai-cost-comparison-detail={series.detailState}>
            <header class="currency-heading">
              <h3 id={currencyHeading}>{currency}</h3>
            </header>
            <dl class="data-facts">
              <div><dt>{t(locale, 'costChanges.previous')}</dt><dd class="numeric-value">{money(series.previous, currency)}</dd></div>
              <div><dt>{t(locale, 'costChanges.current')}</dt><dd class="numeric-value">{money(series.current, currency)}</dd></div>
              <div><dt>{t(locale, 'metric.delta')}</dt><dd class="numeric-value">{change(series.delta, currency)}</dd></div>
              {#if series.detailState === 'unreconciled' && series.residual !== null}
                <div><dt>{t(locale, 'ociCostReport.residual')}</dt><dd class="numeric-value">{change(series.residual, currency)}</dd></div>
              {/if}
            </dl>
            {#if series.detailState === 'incomplete_totals'}
              <p class="panel-note">{t(locale, archive ? 'openaiCost.archiveCoverage' : 'costChanges.coverage')}</p>
            {:else if series.detailState === 'unreconciled'}
              <p class="panel-note">{t(locale, 'openaiCost.comparisonUnreconciled')}</p>
            {:else}
              {#if !series.matched}
                <p class="panel-note">{t(locale, 'openaiCost.comparisonNoMatched')}</p>
              {/if}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
              <div class="table-scroll" role="region" aria-labelledby={'openai-cost-comparison ' + currencyHeading} tabindex="0">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">{t(locale, groupingLabels[report.grouping])}</th>
                      <th scope="col" class="numeric-value">{t(locale, 'costChanges.previous')}</th>
                      <th scope="col" class="numeric-value">{t(locale, 'costChanges.current')}</th>
                      <th scope="col" class="numeric-value">{t(locale, 'metric.delta')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each series.groups as group (group.name)}
                      <tr>
                        <th scope="row" class="group-name"><bdi>{groupName(group.name)}</bdi></th>
                        <td class="numeric-value">{money(group.previous, currency)}</td>
                        <td class="numeric-value">{money(group.current, currency)}</td>
                        <td class="numeric-value">{change(group.delta, currency)}</td>
                      </tr>
                    {/each}
                    {#if series.other !== null}
                      <tr>
                        <th scope="row" colspan="3" class="group-name">{t(locale, 'openaiCost.comparisonOther')}</th>
                        <td class="numeric-value">{change(series.other, currency)}</td>
                      </tr>
                    {/if}
                    {#if series.residual !== null}
                      <tr>
                        <th scope="row" colspan="3" class="group-name">{t(locale, 'ociCostReport.residual')}</th>
                        <td class="numeric-value">{change(series.residual, currency)}</td>
                      </tr>
                    {/if}
                  </tbody>
                </table>
              </div>
              {#if driverGroups.length}
                <details class="disclosure line-item-drivers" data-openai-line-item-drivers="ready">
                  <summary id={driverHeading}>{t(locale, 'openaiCost.drivers')}</summary>
                  <p class="drivers-method">{t(locale, 'openaiCost.driversMethod')}</p>
                  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
                  <div class="table-scroll" role="region" aria-labelledby={driverHeading + ' ' + currencyHeading} tabindex="0">
                    <table>
                      <colgroup><col /></colgroup>
                      <colgroup span="2"></colgroup>
                      <colgroup span="2"></colgroup>
                      <colgroup span="3"></colgroup>
                      <thead>
                        <tr>
                          <th scope="col" rowspan="2">{t(locale, 'openaiCost.lineItem')}</th>
                          <th scope="colgroup" colspan="2">{t(locale, 'openaiCost.quantity')}</th>
                          <th scope="colgroup" colspan="2">{t(locale, 'openaiCost.driversAverage')}</th>
                          <th scope="col" rowspan="2">{t(locale, 'openaiCost.driversQuantityEffect')}</th>
                          <th scope="col" rowspan="2">{t(locale, 'openaiCost.driversAverageEffect')}</th>
                          <th scope="col" rowspan="2">{t(locale, 'openaiCost.driversRoundingResidual')}</th>
                        </tr>
                        <tr>
                          <th scope="col">{t(locale, 'costChanges.previous')}</th>
                          <th scope="col">{t(locale, 'costChanges.current')}</th>
                          <th scope="col">{t(locale, 'costChanges.previous')}</th>
                          <th scope="col">{t(locale, 'costChanges.current')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {#each driverGroups as { group, drivers } (group)}
                          <tr data-openai-line-item-driver={group.name}>
                            <th scope="row" class="group-name">
                              <bdi>{groupName(group.name)}</bdi>
                              <span class="table-secondary">
                                <bdi title={drivers.unit}>{drivers.unit === '1000_tokens' ? formatNumber(locale, 1000) + ' ' : ''}{quantityUnit(drivers.unit) || drivers.unit}</bdi>
                              </span>
                            </th>
                            <td class="numeric-value">{quantityNumber(drivers.previousQuantity)}</td>
                            <td class="numeric-value">{quantityNumber(drivers.currentQuantity)}</td>
                            <td class="numeric-value">{money(drivers.previousAverage, currency)}</td>
                            <td class="numeric-value">{money(drivers.currentAverage, currency)}</td>
                            <td class="numeric-value">{change(drivers.quantityEffect, currency)}</td>
                            <td class="numeric-value">{change(drivers.averageCostEffect, currency)}</td>
                            <td class="numeric-value">{change(drivers.residual, currency)}</td>
                          </tr>
                        {/each}
                      </tbody>
                    </table>
                  </div>
                </details>
              {:else if report.grouping === 'line_item' && series.matched}
                <p class="panel-note drivers-unavailable">{t(locale, 'openaiCost.driversUnavailable')}</p>
              {/if}
            {/if}
          </section>
        {/each}
      </section>
    {/if}

    {#if savedReconciliation}
      <section class="panel" aria-labelledby="openai-saved-comparison"
        data-openai-saved-reconciliation={savedReconciliation.state}>
        <header class="panel-heading">
          <div>
            <h2 id="openai-saved-comparison">{t(locale, 'openaiCost.savedComparison')}</h2>
            <p id="openai-saved-method">{t(locale, archive ? 'openaiCost.archiveComparisonMethod' : 'openaiCost.savedMethod')}</p>
          </div>
        </header>
        {#if savedReconciliation.state === 'unavailable'}
          <p class="panel-empty" role="status">{t(locale, 'openaiCost.savedUnavailable')}</p>
        {:else if !savedReconciliation.rows.length}
          <p class="panel-empty">{t(locale, 'history.noData')}</p>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
          <div class="table-scroll" role="region" aria-labelledby="openai-saved-comparison" tabindex="0">
            <table aria-labelledby="openai-saved-comparison" aria-describedby="openai-saved-method">
              <thead>
                <tr>
                  <th scope="col">{t(locale, 'openaiCost.costDate')}</th>
                  <th scope="col">{t(locale, 'common.currency')}</th>
                  <th scope="col" class="numeric-value">{t(locale, archive ? 'openaiCost.archiveTotal' : 'openaiCost.liveTotal')}</th>
                  <th scope="col" class="numeric-value">{t(locale, 'openaiCost.savedTotal')}</th>
                  <th scope="col">{t(locale, 'openaiCost.savedObserved')}</th>
                  <th scope="col" class="numeric-value">{t(locale, 'openaiCost.difference')}</th>
                  <th scope="col">{t(locale, 'common.status')}</th>
                </tr>
              </thead>
              <tbody>
                {#each savedReconciliation.rows as row (row.day + ':' + row.currency)}
                  <tr data-openai-saved-state={row.status}>
                    <th scope="row"><time datetime={row.day}>{formatCalendarDate(locale, row.day)}</time></th>
                    <td><bdi>{row.currency}</bdi></td>
                    <td class="numeric-value">{money(row.liveTotal, row.currency)}</td>
                    <td class="numeric-value">{money(row.savedTotal, row.currency)}</td>
                    <td>
                      {#if row.savedObservedAt !== null}
                        <time datetime={row.savedObservedAt}>{formatDateTime(locale, 'UTC', row.savedObservedAt)}</time>
                      {:else}
                        {t(locale, 'history.noData')}
                      {/if}
                    </td>
                    <td class="numeric-value">{change(row.difference, row.currency)}</td>
                    <td>{t(locale, archive && row.status === 'missing-live' ? 'openaiCost.archiveMissingTotal' : savedStatusLabels[row.status])}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </section>
    {/if}

    {#each report.days as { day, currencies } (day)}
      {@const dayHeading = 'openai-cost-' + day}
      <section class="panel" aria-labelledby={dayHeading} data-openai-cost-day={day}>
        <header class="panel-heading">
          <h3 id={dayHeading}><time datetime={day}>{formatCalendarDate(locale, day)}</time> UTC</h3>
        </header>
        {#if !currencies.length}
          <p class="panel-empty" data-openai-cost-state="no-data">{t(locale, archive ? 'openaiCost.archiveMissingDay' : 'history.noData')}</p>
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
                        <th scope="row" class="group-name">
                          <bdi>{groupName(group.name)}</bdi>
                          {#if group.model}
                            <span class="table-secondary">{t(locale, 'costChanges.openRouterModel')} · <bdi>{group.model}</bdi></span>
                          {/if}
                          {#if group.tokenType}
                            <span class="table-secondary">{t(locale, 'openaiCost.tokenType')} · <bdi>{group.tokenType}</bdi></span>
                          {/if}
                        </th>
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
  .archive-panel { margin-block-end: .8rem; }
  .archive-list { margin: 0; padding-inline-start: 0; list-style: none; }
  .archive-list > li + li { border-block-start: 1px solid var(--border); }
  .archive-entry {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: .25rem 1rem;
    min-block-size: 44px;
    padding: .65rem 1rem;
    color: var(--text);
    text-decoration: none;
  }
  .archive-entry:hover, .archive-entry[aria-current] { background: var(--surface-muted); }
  .archive-entry-title { color: var(--accent); font-weight: 600; text-decoration: underline; }
  .archive-entry-details { display: flex; flex-wrap: wrap; gap: .25rem 1rem; color: var(--text-muted); font-size: .85rem; }
  .archive-periods { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; padding: .75rem 1rem; }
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
  .line-item-drivers { margin: .75rem 1.15rem 1.05rem; }
  .line-item-drivers summary { min-block-size: 44px; cursor: pointer; }
  .line-item-drivers thead th { white-space: normal; }
  .drivers-method { margin: .65rem 0; color: var(--muted); font-size: .85rem; }
  .drivers-unavailable { margin-block-start: .75rem; }
</style>
