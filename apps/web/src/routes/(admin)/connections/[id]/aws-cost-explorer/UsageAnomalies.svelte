<script lang="ts">
  import { formatAlertValue, formatAnomalyThresholds } from '$lib/alert-values';
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import type { DailyCostAnomaly } from '../../../../../../../../packages/pricing/src/anomalies.ts';
  import type { PageData } from './$types';

  let { locale, anomaly, report, comparisonSelection }: {
    locale: Locale;
    anomaly: NonNullable<PageData['anomaly']>;
    report: NonNullable<PageData['report']>;
    comparisonSelection: PageData['comparisonSelection'];
  } = $props();

  const candidateLabels = {
    ready: 'awsCostExplorer.anomalyReady',
    estimated: 'awsCostExplorer.anomalyEstimated',
    estimate_unknown: 'awsCostExplorer.anomalyEstimateUnknown',
    missing: 'awsCostExplorer.anomalyMissing',
    amounts_missing: 'awsCostExplorer.anomalyAmountsMissing',
    adjustment: 'anomaly.adjustment'
  } as const;
  const kindLabels = {
    normal: 'anomaly.normal',
    unavailable: 'common.unavailable',
    new_spend: 'anomaly.newSpend',
    spike: 'anomaly.spike',
    sustained_increase: 'anomaly.sustained'
  } as const;
  const reasonLabels = {
    missing_candidate: 'awsCostExplorer.anomalyAmountUnavailable',
    excluded_adjustment: 'anomaly.adjustment',
    insufficient_baseline: 'anomaly.insufficient',
    zero_baseline: 'awsCostExplorer.anomalyZeroBaseline',
    thresholds_exceeded: 'awsCostExplorer.anomalyThresholdsExceeded',
    consecutive_increases: 'awsCostExplorer.anomalyConsecutiveIncreases'
  } as const;
  const amountFields = [
    ['observed', 'anomaly.observed'], ['expected', 'anomaly.expected'], ['delta', 'metric.delta']
  ] as const;
  type Finding = { service: string; usageType?: string; assessment: DailyCostAnomaly };
</script>

{#snippet amount(value: string | null, currency: string)}
  <bdi>{value === null ? t(locale, 'common.unavailable') : formatAlertValue(locale, value, currency, 'money')}</bdi>
{/snippet}

{#snippet baseline({ start, end, usableDays }: DailyCostAnomaly['baseline'])}
  {t(locale, 'awsCostExplorer.anomalyBaseline', {
    from: formatCalendarDate(locale, start),
    to: formatCalendarDate(locale, end),
    count: formatNumber(locale, usableDays)
  })}
{/snippet}

{#snippet findingsTable(headingId: string, findings: readonly Finding[], anomalous: number, byUsageType = false)}
  {#if findings.length}
    {#if findings.length < anomalous}
      <p class="assessment-meta">{t(locale, 'awsCostExplorer.anomalyMoreFindings', {
        shown: formatNumber(locale, findings.length),
        total: formatNumber(locale, anomalous)
      })}</p>
    {/if}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby={headingId} tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">{t(locale, byUsageType ? 'awsCostExplorer.serviceAndUsageType' : 'costChanges.service')}</th>
            {#each amountFields as [field, label] (field)}
              <th scope="col" class="numeric-value">{t(locale, label)}</th>
            {/each}
            <th scope="col">{t(locale, 'common.status')}</th>
          </tr>
        </thead>
        <tbody>
          {#each findings as { service, usageType, assessment } (JSON.stringify([service, usageType]))}
            <tr data-aws-cost-explorer-anomaly-service={byUsageType ? undefined : service}
              data-aws-cost-explorer-anomaly-usage-type={usageType}>
              <th scope="row">
                <bdi>{service}</bdi>
                {#if byUsageType}
                  <bdi class="table-secondary">{usageType || t(locale, 'awsCostExplorer.unassignedUsageType')}</bdi>
                {/if}
              </th>
              {#each amountFields as [field] (field)}
                <td class="numeric-value">{@render amount(assessment[field], assessment.currency)}</td>
              {/each}
              <td>
                <strong>{t(locale, kindLabels[assessment.kind])}</strong>
                <small class="table-secondary">{@render baseline(assessment.baseline)}</small>
                {#if byUsageType && assessment.reason !== 'within_thresholds'}
                  <small class="table-secondary">{t(locale, reasonLabels[assessment.reason])}</small>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
{/snippet}

<section id="aws-cost-explorer-anomalies" class="panel" aria-labelledby="aws-cost-explorer-anomaly-title"
  data-aws-cost-explorer-anomaly-date={anomaly.date} data-aws-cost-explorer-anomaly-state={anomaly.candidateState}>
  <header class="panel-heading">
    <div>
      <h2 id="aws-cost-explorer-anomaly-title">{t(locale, 'awsCostExplorer.anomalyTitle')}</h2>
      <p>{t(locale, 'awsCostExplorer.anomalyScope')}</p>
      <p>{t(locale, 'awsCostExplorer.anomalyMethod')}</p>
      <p>{t(locale, 'awsCostExplorer.anomalySource', { when: formatDateTime(locale, 'UTC', report.observedAt) })}</p>
    </div>
  </header>
  <form class="filter-bar" method="GET" action="#aws-cost-explorer-anomalies">
    {#if comparisonSelection}<input type="hidden" name="comparison" value={comparisonSelection} />{/if}
    <label class="field">
      <span>{t(locale, 'awsCostExplorer.date')}</span>
      <input type="date" name="anomalyDate" value={anomaly.date} min={report.from} max={report.to} required />
    </label>
    <button type="submit" class="button button-secondary">{t(locale, 'awsCostExplorer.anomalyReviewDate')}</button>
  </form>
  <p class="candidate-state">{t(locale, candidateLabels[anomaly.candidateState])}</p>
  {#each anomaly.series as { account, services, usageTypes } (account.currency)}
    {@const serviceHeading = 'aws-cost-explorer-anomaly-services-' + account.currency}
    {@const usageTypeHeading = 'aws-cost-explorer-anomaly-usage-types-' + account.currency}
    <div class="currency-assessment" data-aws-cost-explorer-anomaly-currency={account.currency}>
      <h3>{t(locale, 'awsCostExplorer.anomalyAccountTotal')} · <bdi>{account.currency}</bdi></h3>
      <dl class="assessment-amounts">
        {#each amountFields as [field, label] (field)}
          <div>
            <dt>{t(locale, label)}</dt>
            <dd class="numeric-value">{@render amount(account[field], account.currency)}</dd>
          </div>
        {/each}
      </dl>
      <p><strong>{t(locale, kindLabels[account.kind])}</strong>
        {#if account.reason !== 'within_thresholds'}
          <span class="assessment-meta">{t(locale, reasonLabels[account.reason])}</span>
        {/if}
      </p>
      <p class="assessment-meta">{@render baseline(account.baseline)}</p>
      <p class="assessment-meta">{formatAnomalyThresholds(locale, account.currency,
        account.thresholds.minimumAbsoluteIncrease, account.thresholds.minimumRelativeIncreaseBps)}</p>

      <h4 id={serviceHeading}>{t(locale, 'awsCostExplorer.anomalyServices')}</h4>
      <p class="assessment-meta">{t(locale, 'awsCostExplorer.anomalyServiceCoverage', {
        comparable: formatNumber(locale, services.comparable),
        present: formatNumber(locale, services.present),
        anomalous: formatNumber(locale, services.anomalous)
      })}</p>
      {@render findingsTable(serviceHeading, services.findings, services.anomalous)}
      {#if usageTypes}
        <h4 id={usageTypeHeading}>{t(locale, 'awsCostExplorer.anomalyUsageTypes')}</h4>
        <p class="assessment-meta">{t(locale, 'awsCostExplorer.anomalyUsageTypeCoverage', {
          comparable: formatNumber(locale, usageTypes.comparable),
          present: formatNumber(locale, usageTypes.present),
          anomalous: formatNumber(locale, usageTypes.anomalous)
        })}</p>
        {#if usageTypes.unattributed}
          <p class="assessment-meta">{t(locale, 'awsCostExplorer.anomalyUnassignedUsageTypes', {
            count: formatNumber(locale, usageTypes.unattributed)
          })}</p>
        {/if}
        {@render findingsTable(usageTypeHeading, usageTypes.findings, usageTypes.anomalous, true)}
      {/if}
    </div>
  {/each}
</section>

<style>
  .candidate-state {
    padding: 0 16px 0.85rem;
  }

  .currency-assessment {
    display: grid;
    gap: 0.35rem;
    padding: 0.9rem 16px;
    border-block-start: 1px solid var(--border);
    min-inline-size: 0;
  }

  .assessment-amounts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
    gap: 0.65rem;
    margin: 0.35rem 0;
  }

  .assessment-amounts dd {
    margin: 0.12rem 0 0;
  }

  .assessment-amounts dt,
  .assessment-meta {
    color: var(--muted);
    font-size: 0.85rem;
  }

  .currency-assessment strong + span {
    margin-inline-start: 0.35rem;
  }

  .currency-assessment h4 {
    margin-block-start: 0.45rem;
  }

  .currency-assessment th.numeric-value {
    text-align: end;
  }

  .currency-assessment th,
  .currency-assessment td {
    overflow-wrap: anywhere;
  }
</style>
