<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t } from '$lib/i18n';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import { lookup } from '$lib/ui/measurements';
  import { costChangePeriods } from '../../../../../../../../packages/pricing/src/cost-changes.ts';
  import { addDecimal } from '../../../../../../../../packages/pricing/src/decimal.ts';
  import UsageAnomalies from './UsageAnomalies.svelte';
  import UsageForecast from './UsageForecast.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const locale = $derived(data.locale);
  const quote = $derived(form?.quote);
  const report = $derived(data.report);
  const reportHasUsageTypes = $derived(report?.grouping === 'usage-service-type');
  const comparison = $derived(data.comparison);
  const comparisonPeriod = $derived(data.comparisonSelection ?? 'day');
  const selectedAnomalyQuery = $derived(data.anomalyDate ? '&anomalyDate=' + encodeURIComponent(data.anomalyDate) : '');
  const actionQuery = $derived((data.comparisonSelection ? '&comparison=' + data.comparisonSelection : '') + selectedAnomalyQuery);
  const comparisonSides = [
    ['current', 'costChanges.current'],
    ['previous', 'costChanges.previous']
  ] as const;
  const coverageIssues = [
    ['estimated', 'awsCostExplorer.comparisonEstimated'],
    ['estimateUnknown', 'awsCostExplorer.comparisonEstimateUnknown'],
    ['missing', 'awsCostExplorer.comparisonMissing'],
    ['amountsMissing', 'awsCostExplorer.comparisonAmountsMissing']
  ] as const;
  const groupingLabels = {
    total: 'awsCostExplorer.dailyTotal',
    service: 'awsCostExplorer.byService',
    'usage-service': 'awsCostExplorer.usageByService',
    'usage-service-type': 'awsCostExplorer.usageByServiceAndType'
  } as const;
  const errorLabels = {
    invalidInput: 'awsCostExplorer.invalidInput',
    confirmationRequired: 'awsCostExplorer.confirmationRequired',
    quoteUnavailable: 'awsCostExplorer.quoteUnavailable',
    unavailable: 'awsCostExplorer.unavailable',
    running: 'awsCostExplorer.running',
    credentialsChanged: 'awsCostExplorer.credentialsChanged',
    providerFailure: 'awsCostExplorer.providerFailure',
    unauthorized: 'awsCostExplorer.unauthorized',
    rateLimited: 'awsCostExplorer.rateLimited',
    tooLarge: 'awsCostExplorer.tooLarge',
    timeout: 'awsCostExplorer.timeout'
  } as const;
  const maxCost = $derived(formatAlertValue(locale, data.maxCostUsd, 'USD', 'money'));
  let selectedService = $state('');
  const services = $derived([...new Set((report?.days ?? []).flatMap(day =>
    day.amounts.flatMap(row => row.service === null ? [] : [row.service])))].sort((a,b) => a.localeCompare(b,locale)));
  const chartService = $derived(services.includes(selectedService) ? selectedService : services[0]);
  const chartSamples = $derived.by(() => {
    const samples = (report?.days ?? []).flatMap(day => {
      const rows = day.amounts.filter(row => report?.grouping === 'total' || row.service === chartService);
      if (!reportHasUsageTypes) {
        return rows.map(row => ({
          at: day.date, calendarDate: true, value: row.amount, currency: row.currency
        }));
      }
      // A missing amount has no currency, so every series for this service is incomplete on this day.
      if (day.missingUsageTypes?.some(row => row.service === chartService)) return [];
      return [...Map.groupBy(rows, row => row.currency)].map(([currency, amounts]) => ({
        at: day.date, calendarDate: true, currency,
        value: amounts.reduce((total, { amount }) => addDecimal(total, amount), '0')
      }));
    });
    return Map.groupBy(samples, sample => sample.currency);
  });

  function inclusiveEnd(exclusiveEnd: string) {
    return new Date(Date.parse(exclusiveEnd) - 86_400_000).toISOString().slice(0, 10);
  }

  function eligibleDays(observed: number, expected: number) {
    return t(locale, 'awsCostExplorer.comparisonEligible', {
      observed: formatNumber(locale, observed),
      expected: formatNumber(locale, expected)
    });
  }

  function estimateLabel(estimated: boolean | null) {
    if (estimated === null) return t(locale, 'common.unknown');
    return t(locale, estimated ? 'metric.estimated' : 'awsCostExplorer.estimateFlagOff');
  }
</script>

<svelte:head>
  <title>{t(locale, 'awsCostExplorer.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={'/connections/' + encodeURIComponent(data.connection.id) + '?view=billing'}>
      {data.connection.label}
    </a>
    <h1>{t(locale, 'awsCostExplorer.title')}</h1>
    <p class="page-description">{t(locale, 'awsCostExplorer.description')}</p>
  </div>
</header>

<section class="panel form-panel query-panel" aria-labelledby="aws-cost-explorer-query">
  <h2 id="aws-cost-explorer-query">{t(locale, 'awsCostExplorer.requestReport')}</h2>
  <p id="aws-cost-explorer-range">{t(locale, 'awsCostExplorer.range', { max: formatNumber(locale, data.maxDays) })}</p>
  <p id="aws-cost-explorer-pricing">
    {t(locale, 'awsCostExplorer.pricing', {
      perRequest: formatAlertValue(locale, data.costPerRequestUsd, 'USD', 'money'),
      count: formatNumber(locale, data.maxRequests),
      maxCost
    })}
    <a href="https://aws.amazon.com/aws-cost-management/aws-cost-explorer/pricing/" target="_blank" rel="noreferrer">
      {t(locale, 'awsCostExplorer.awsPricing')}
    </a>
  </p>

  {#if data.available}
    <form class="filter-bar query-form" method="POST" action={'?/prepare' + actionQuery} aria-describedby="aws-cost-explorer-range aws-cost-explorer-pricing">
      <label class="field">
        <span>{t(locale, 'common.from')}</span>
        <input type="date" name="from" value={form?.input?.from ?? quote?.from ?? data.defaults.from} max={data.defaults.to} required />
      </label>
      <label class="field">
        <span>{t(locale, 'common.to')}</span>
        <input type="date" name="to" value={form?.input?.to ?? quote?.to ?? data.defaults.to} max={data.defaults.to} required />
      </label>
      <label class="field grouping-field">
        <span>{t(locale, 'awsCostExplorer.grouping')}</span>
        <select name="grouping" value={form?.input?.grouping ?? quote?.grouping ?? data.defaults.grouping}>
          {#each Object.entries(groupingLabels) as [grouping, label] (grouping)}
            <option value={grouping}>{t(locale, label)}</option>
          {/each}
        </select>
      </label>
      <button type="submit" class={['button', quote ? 'button-secondary' : 'button-primary']}>
        {t(locale, 'awsCostExplorer.prepare')}
      </button>
    </form>
    {#if !data.anomaly && quote?.grouping !== 'usage-service' && quote?.grouping !== 'usage-service-type'}
      <p class="anomaly-request-hint">{t(locale, 'awsCostExplorer.anomalyRequestHint')}</p>
    {/if}
  {/if}

  {#if form?.error}
    <p class="request-error" role="alert">
      {t(locale, lookup(errorLabels, form.error) ?? 'awsCostExplorer.providerFailure')}
      {#if 'retryAt' in form && typeof form.retryAt === 'string'}
        {t(locale, 'awsCostExplorer.retryAfter', { when: formatDateTime(locale, 'UTC', form.retryAt) })}
      {/if}
    </p>
  {:else if !data.available}
    <p role="status">{t(locale, 'awsCostExplorer.unavailable')}</p>
  {/if}

  <details class="disclosure setup" open={form?.error === 'unauthorized'}>
    <summary>{t(locale, 'awsCostExplorer.setup')}</summary>
    <div class="disclosure-body">
      <p>{t(locale, 'awsCostExplorer.setupInstructions')}
        <a href="https://docs.aws.amazon.com/cost-management/latest/userguide/ce-enable.html" target="_blank" rel="noreferrer">
          {t(locale, 'awsCostExplorer.setupGuide')}
        </a>
      </p>
    </div>
  </details>
</section>

{#snippet dateRange(from: string, to: string)}
  <time datetime={from}>{formatCalendarDate(locale, from)}</time>
  {#if from !== to}
    <span>–</span>
    <time datetime={to}>{formatCalendarDate(locale, to)}</time>
  {/if}
  <span>UTC</span>
{/snippet}

{#if data.available && quote}
  <section class="panel form-panel query-panel" aria-labelledby="aws-cost-explorer-confirmation">
    <h2 id="aws-cost-explorer-confirmation">{t(locale, 'awsCostExplorer.confirmation')}</h2>
    <p>{@render dateRange(quote.from, quote.to)} · {t(locale, groupingLabels[quote.grouping])}</p>
    {#if quote.grouping === 'usage-service-type'}
      <p>{t(locale, 'awsCostExplorer.usageTypeQuoteScope')}</p>
      <p id="aws-cost-explorer-usage-type-limits">{t(locale, 'awsCostExplorer.usageTypeQuoteLimits', {
        groups: formatNumber(locale, data.usageTypeMaxGroups),
        size: formatNumber(locale, data.usageTypeMaxKiB)
      })}</p>
    {:else if quote.grouping === 'usage-service'}
      <p>{t(locale, 'awsCostExplorer.usageQuoteScope')}</p>
    {/if}
    <p id="aws-cost-explorer-expiry">
      {t(locale, 'awsCostExplorer.expiresAt', { when: formatDateTime(locale, 'UTC', quote.expiresAt) })}
    </p>
    <form class="stack-form confirm-form" method="POST" action={'?/confirm' + actionQuery}
      aria-describedby={'aws-cost-explorer-expiry aws-cost-explorer-pricing' +
        (quote.grouping === 'usage-service-type' ? ' aws-cost-explorer-usage-type-limits' : '')}>
      <input type="hidden" name="quoteId" value={quote.id} />
      <label class="charge-acceptance">
        <input type="checkbox" name="acceptCharge" value="yes" required />
        <span>{t(locale, 'awsCostExplorer.acceptCharge', { maxCost })}</span>
      </label>
      <button type="submit" class="button button-primary">{t(locale, 'awsCostExplorer.confirm')}</button>
    </form>
  </section>
{/if}

{#snippet comparisonColumns(first: 'common.currency' | 'costChanges.service' | 'awsCostExplorer.serviceAndUsageType')}
  <thead>
    <tr>
      <th scope="col">{t(locale, first)}</th>
      {#each comparisonSides as [side, label] (side)}
        <th scope="col" class="numeric-value">{t(locale, label)}</th>
      {/each}
      <th scope="col" class="numeric-value">{t(locale, 'metric.delta')}</th>
    </tr>
  </thead>
{/snippet}

{#snippet comparisonAmounts(row: { current: string; previous: string; delta: string }, currency: string)}
  {#each comparisonSides as [side] (side)}
    <td class="numeric-value"><bdi>{formatAlertValue(locale, row[side], currency, 'money')}</bdi></td>
  {/each}
  <td class="numeric-value"><bdi>{formatAlertValue(locale, row.delta, currency, 'money')}</bdi></td>
{/snippet}

<UsageForecast {locale} forecast={data.forecast} />

{#if report}
  {#if data.anomaly}
    <UsageAnomalies {locale} {report} anomaly={data.anomaly} comparisonSelection={data.comparisonSelection} />
  {/if}
  <section id="aws-cost-explorer-comparison" class="panel" aria-labelledby="aws-cost-explorer-comparison-title"
    data-aws-cost-explorer-comparison data-aws-cost-explorer-comparison-period={comparisonPeriod}>
    <header class="panel-heading">
      <div>
        <h2 id="aws-cost-explorer-comparison-title">{t(locale, 'awsCostExplorer.comparisonTitle')}</h2>
        <p>{t(locale, 'awsCostExplorer.comparisonMethod')}</p>
        {#if reportHasUsageTypes}
          <p>{t(locale, 'awsCostExplorer.comparisonUsageTypeSource')}</p>
        {:else if report.grouping === 'usage-service'}
          <p>{t(locale, 'awsCostExplorer.comparisonUsageSource')}</p>
        {:else if report.grouping === 'service'}
          <p>{t(locale, 'awsCostExplorer.comparisonServiceSource')}</p>
        {/if}
      </div>
    </header>
    <nav class="comparison-periods" aria-label={t(locale, 'common.period')}>
      {#each costChangePeriods as period (period)}
        <a href={'?comparison=' + period + selectedAnomalyQuery + '#aws-cost-explorer-comparison'}
          aria-current={period === comparisonPeriod ? 'page' : undefined}>
          {t(locale, `costChanges.${period}`)}
        </a>
      {/each}
    </nav>
    {#if comparison}
      <dl class="comparison-windows">
        {#each comparisonSides as [side, label] (side)}
          {@const window = comparison.windows[side]}
          {@const coverage = comparison.coverage[side]}
          <div class="comparison-window">
            <dt>{t(locale, label)}</dt>
            <dd>{@render dateRange(window.start, inclusiveEnd(window.end))}</dd>
            <dd class="comparison-coverage">
              {eligibleDays(coverage.observed, coverage.expected)}
              {#if coverage.observed < coverage.expected}
                <ul class="comparison-issues">
                  {#each coverageIssues as [issue, issueLabel] (issue)}
                    {#if coverage[issue]}
                      {@const dates = coverage.unavailable?.filter(day => day.reason === issue) ?? []}
                      {#snippet issueCount()}
                        <span>{t(locale, issueLabel)}</span>
                        <bdi>{formatNumber(locale, coverage[issue])}</bdi>
                      {/snippet}
                      <li>
                        {#if dates.length}
                          <details class="coverage-issue">
                            <summary>{@render issueCount()}</summary>
                            <ul class="coverage-dates">
                              {#each dates as { date } (date)}
                                <li><time datetime={date}>{formatCalendarDate(locale, date)}</time></li>
                              {/each}
                            </ul>
                          </details>
                        {:else}
                          {@render issueCount()}
                        {/if}
                      </li>
                    {/if}
                  {/each}
                </ul>
              {/if}
            </dd>
          </div>
        {/each}
      </dl>
      {#if comparison.comparisons.length || comparison.gaps.length}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
        <div class="table-scroll" role="region" aria-labelledby="aws-cost-explorer-comparison-title" tabindex="0">
          <table>
            {@render comparisonColumns('common.currency')}
            <tbody>
              {#each comparison.comparisons as row (row.currency)}
                <tr data-aws-cost-explorer-comparison-currency={row.currency}>
                  <th scope="row"><bdi>{row.currency}</bdi></th>
                  {@render comparisonAmounts(row, row.currency)}
                </tr>
              {/each}
              {#each comparison.gaps as gap (gap.currency)}
                <tr>
                  <th scope="row"><bdi>{gap.currency}</bdi></th>
                  <td class="numeric-value">{eligibleDays(gap.currentObservedDays, comparison.coverage.current.expected)}</td>
                  <td class="numeric-value">{eligibleDays(gap.previousObservedDays, comparison.coverage.previous.expected)}</td>
                  <td class="numeric-value">{t(locale, 'common.unavailable')}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <p class="panel-empty">{t(locale, 'costChanges.unavailable')}</p>
      {/if}
      {#if report.grouping !== 'total'}
        {#each comparison.comparisons as row (row.currency)}
          {#if row.items.length || row.servicesResidual}
            <details class="disclosure service-comparison">
              <summary id={'aws-cost-explorer-services-' + row.currency}>
                {t(locale, 'awsCostExplorer.comparisonServices', { currency: row.currency })}
              </summary>
              {#if row.other}
                <p>{t(locale, 'awsCostExplorer.comparisonServicePreview')}</p>
              {/if}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
              <div class="table-scroll" role="region" aria-labelledby={'aws-cost-explorer-services-' + row.currency} tabindex="0">
                <table>
                  {@render comparisonColumns('costChanges.service')}
                  <tbody>
                    {#each row.items as service (service.id)}
                      <tr>
                        <th scope="row"><bdi>{service.label}</bdi></th>
                        {@render comparisonAmounts(service, row.currency)}
                      </tr>
                    {/each}
                    {#if row.other}
                      <tr data-aws-cost-explorer-comparison-other>
                        <th scope="row">{t(locale, 'awsCostExplorer.comparisonOtherServices', { count: formatNumber(locale, row.other.count) })}</th>
                        {@render comparisonAmounts(row.other, row.currency)}
                      </tr>
                    {/if}
                    {#if row.servicesResidual}
                      <tr data-aws-cost-explorer-comparison-service-residual>
                        <th scope="row">{t(locale, 'awsCostExplorer.comparisonServiceResidual')}</th>
                        {@render comparisonAmounts(row.servicesResidual, row.currency)}
                      </tr>
                    {/if}
                  </tbody>
                </table>
              </div>
            </details>
          {/if}
          {#if row.usageTypes}
            <details class="disclosure service-comparison">
              <summary id={'aws-cost-explorer-usage-types-' + row.currency}>
                {t(locale, 'awsCostExplorer.comparisonUsageTypes', { currency: row.currency })}
              </summary>
              {#if row.usageTypes.otherCount}
                <p>{t(locale, 'awsCostExplorer.comparisonUsageTypePreview', {
                  count: formatNumber(locale, row.usageTypes.otherCount)
                })}</p>
              {/if}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
              <div class="table-scroll" role="region" aria-labelledby={'aws-cost-explorer-usage-types-' + row.currency} tabindex="0">
                <table>
                  {@render comparisonColumns('awsCostExplorer.serviceAndUsageType')}
                  <tbody>
                    {#each row.usageTypes.items as item (item.id)}
                      {@const [service, usageType] = JSON.parse(item.id) as [string, string]}
                      <tr data-aws-cost-explorer-comparison-usage-type={usageType}>
                        <th scope="row" class="usage-type-name">
                          <bdi>{service}</bdi>
                          <bdi class="table-secondary">{usageType || t(locale, 'awsCostExplorer.unassignedUsageType')}</bdi>
                        </th>
                        {@render comparisonAmounts(item, row.currency)}
                      </tr>
                    {/each}
                    <tr data-aws-cost-explorer-comparison-usage-type-residual>
                      <th scope="row">{t(locale, 'awsCostExplorer.comparisonUsageTypeResidual')}</th>
                      {@render comparisonAmounts(row.usageTypes.residual, row.currency)}
                    </tr>
                  </tbody>
                </table>
              </div>
            </details>
          {/if}
        {/each}
      {/if}
    {:else}
      <p class="panel-empty">{t(locale, 'awsCostExplorer.comparisonWaiting')}</p>
    {/if}
  </section>

  <section class="panel" aria-labelledby="aws-cost-explorer-result">
    <header class="panel-heading">
      <div>
        <h2 id="aws-cost-explorer-result">{t(locale, 'awsCostExplorer.savedReport')}</h2>
        <p>{@render dateRange(report.from, report.to)} · {t(locale, groupingLabels[report.grouping])}</p>
        <p>{t(locale, 'awsCostExplorer.retrieved', {
          when: formatDateTime(locale, 'UTC', report.observedAt),
          count: formatNumber(locale, report.requestCount)
        })}</p>
      </div>
    </header>
    {#if chartSamples.size || (reportHasUsageTypes && services.length > 1)}
      <div class="daily-charts">
        {#if services.length > 1}
          <label class="field">
            <span>{t(locale, 'costChanges.service')}</span>
            <select value={chartService} onchange={(event) => selectedService = event.currentTarget.value}>
              {#each services as service (service)}<option value={service}>{service}</option>{/each}
            </select>
          </label>
        {/if}
        {#if reportHasUsageTypes}
          <p class="chart-scope">{t(locale, 'awsCostExplorer.usageTypeChartScope')}</p>
        {/if}
        {#each chartSamples as [currency, samples] (currency)}
          {@const label = (chartService ?? t(locale, 'awsCostExplorer.dailyTotal')) + ' · ' + currency}
          <h3>{label}</h3>
          <MetricTimeSeries {locale} timeZone="UTC" {label} mode="line" grain="daily" {samples}
            dateLabel={t(locale, 'awsCostExplorer.date')}
            formatValue={(value) => formatAlertValue(locale, value, currency, 'money')}
            formatAxisValue={(value) => formatNumber(locale, value, { maximumSignificantDigits: 3 })} />
        {:else}
          <p>{t(locale, 'history.noData')}</p>
        {/each}
      </div>
    {/if}
    {#if report.days.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby="aws-cost-explorer-result" tabindex="0">
        <table>
          <thead>
            <tr>
              <th scope="col">{t(locale, 'awsCostExplorer.date')}</th>
              {#if report.grouping !== 'total'}<th scope="col">{t(locale, 'costChanges.service')}</th>{/if}
              {#if reportHasUsageTypes}<th scope="col">{t(locale, 'awsCostExplorer.usageType')}</th>{/if}
              <th scope="col" class="numeric-value">{t(locale, 'awsCostExplorer.amount')}</th>
              <th scope="col">{t(locale, 'awsCostExplorer.estimateStatus')}</th>
            </tr>
          </thead>
          {#each report.days as day (day.date)}
            {@const rows = [
              ...day.amounts,
              ...(day.missingServices ?? []).map(service => ({ service, usageType: undefined, amount: null, currency: null })),
              ...(day.missingUsageTypes ?? []).map(group => ({ ...group, amount: null, currency: null }))
            ]}
            <tbody>
              {#each rows as row, rowIndex (JSON.stringify([row.service, row.usageType, row.currency]))}
                <tr>
                  {#if rowIndex === 0}
                    <th scope="rowgroup" rowspan={rows.length}><time datetime={day.date}>{formatCalendarDate(locale, day.date)}</time></th>
                  {/if}
                  {#if report.grouping !== 'total'}
                    <th scope="row" class={{ 'usage-type-name': reportHasUsageTypes }}>
                      <bdi>{row.service ?? t(locale, 'common.unknown')}</bdi>
                    </th>
                  {/if}
                  {#if reportHasUsageTypes}
                    <td class="usage-type-name"><bdi>{row.usageType || t(locale, 'awsCostExplorer.unassignedUsageType')}</bdi></td>
                  {/if}
                  <td class="numeric-value"><bdi>{row.amount !== null && row.currency !== null
                    ? formatAlertValue(locale, row.amount, row.currency, 'money') : t(locale, 'common.unavailable')}</bdi></td>
                  {#if rowIndex === 0}<td rowspan={rows.length}>{estimateLabel(day.estimated)}</td>{/if}
                </tr>
              {:else}
                <tr>
                  <th scope="row"><time datetime={day.date}>{formatCalendarDate(locale, day.date)}</time></th>
                  <td colspan={reportHasUsageTypes ? 3 : report.grouping !== 'total' ? 2 : 1}>{t(locale, 'history.noData')}</td>
                  <td>{estimateLabel(day.estimated)}</td>
                </tr>
              {/each}
            </tbody>
          {/each}
        </table>
      </div>
    {:else}
      <p class="panel-empty">{t(locale, 'history.noData')}</p>
    {/if}
  </section>
{/if}

<style>
  .query-panel {
    max-inline-size: 46rem;
  }

  .query-panel > p + p {
    margin-block-start: 0.55rem;
  }

  .query-form {
    padding: 0;
    margin-block-start: 1rem;
  }

  .grouping-field {
    max-inline-size: 100%;
  }

  .anomaly-request-hint {
    color: var(--muted);
    margin-block-start: 0.6rem;
    font-size: 0.85rem;
  }

  .request-error {
    color: var(--danger);
    margin-block-start: 0.8rem;
  }

  .confirm-form {
    justify-items: start;
    margin-block-start: 0.7rem;
  }

  .charge-acceptance {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    min-block-size: 44px;
    cursor: pointer;
  }

  .charge-acceptance input {
    flex: none;
    inline-size: 1rem;
    block-size: 1rem;
  }

  .setup {
    margin-block-start: 0.8rem;
  }

  #aws-cost-explorer-comparison th.numeric-value {
    text-align: end;
  }

  .comparison-periods {
    display: flex;
    flex-wrap: wrap;
    gap: 0 1rem;
    padding-inline: 16px;
    border-block-end: 1px solid var(--border);
  }

  .comparison-periods a {
    display: inline-flex;
    align-items: center;
    min-block-size: 44px;
    padding-inline: 0.25rem;
    border-block-end: 2px solid transparent;
    color: var(--muted);
    text-decoration: none;
  }

  .comparison-periods a:hover {
    color: var(--text);
  }

  .comparison-periods a[aria-current] {
    border-color: var(--primary);
    color: var(--text);
    font-weight: 650;
  }

  .comparison-windows {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr));
    gap: 0.75rem;
    margin: 0;
    padding: 16px;
  }

  .comparison-window {
    display: grid;
    align-content: start;
    gap: 0.28rem;
    padding: 0.7rem 0.85rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-muted);
  }

  .comparison-window dt {
    font-weight: 650;
  }

  .comparison-window dd {
    margin: 0;
  }

  .comparison-coverage {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .comparison-issues {
    display: grid;
    gap: 0.2rem;
    margin: 0.38rem 0 0;
    padding: 0;
    list-style: none;
  }

  .comparison-issues bdi {
    margin-inline-start: 0.5rem;
    font-weight: 650;
  }

  .coverage-issue summary {
    min-block-size: 44px;
    padding-block: 0.65rem;
    cursor: pointer;
  }

  .coverage-dates {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    margin-block-end: 0.35rem;
    padding-inline-start: 1rem;
    list-style: none;
  }

  .service-comparison {
    margin: 0.75rem 16px;
  }

  .service-comparison summary {
    min-block-size: 44px;
  }

  .service-comparison p {
    padding: 0.5rem;
    color: var(--muted);
    font-size: 0.85rem;
  }

  .daily-charts {
    display: grid;
    gap: 0.5rem;
    padding: 16px;
    border-block-end: 1px solid var(--border);
    min-inline-size: 0;
  }

  .daily-charts :is(h3, select),
  .grouping-field select {
    max-inline-size: 100%;
    overflow-wrap: anywhere;
  }

  .chart-scope {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .usage-type-name {
    overflow-wrap: anywhere;
  }
</style>
