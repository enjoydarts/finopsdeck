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
  {#each anomaly.series as { account, services } (account.currency)}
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

      <h4 id={'aws-cost-explorer-anomaly-services-' + account.currency}>{t(locale, 'awsCostExplorer.anomalyServices')}</h4>
      <p class="assessment-meta">{t(locale, 'awsCostExplorer.anomalyServiceCoverage', {
        comparable: formatNumber(locale, services.comparable),
        present: formatNumber(locale, services.present),
        anomalous: formatNumber(locale, services.anomalous)
      })}</p>
      {#if services.findings.length}
        {#if services.findings.length < services.anomalous}
          <p class="assessment-meta">{t(locale, 'awsCostExplorer.anomalyMoreFindings', {
            shown: formatNumber(locale, services.findings.length),
            total: formatNumber(locale, services.anomalous)
          })}</p>
        {/if}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
        <div class="table-scroll" role="region" aria-labelledby={'aws-cost-explorer-anomaly-services-' + account.currency} tabindex="0">
          <table>
            <thead>
              <tr>
                <th scope="col">{t(locale, 'costChanges.service')}</th>
                {#each amountFields as [field, label] (field)}
                  <th scope="col" class="numeric-value">{t(locale, label)}</th>
                {/each}
                <th scope="col">{t(locale, 'common.status')}</th>
              </tr>
            </thead>
            <tbody>
              {#each services.findings as { service, assessment } (service)}
                <tr data-aws-cost-explorer-anomaly-service={service}>
                  <th scope="row"><bdi>{service}</bdi></th>
                  {#each amountFields as [field] (field)}
                    <td class="numeric-value">{@render amount(assessment[field], assessment.currency)}</td>
                  {/each}
                  <td>
                    <strong>{t(locale, kindLabels[assessment.kind])}</strong>
                    <small class="table-secondary">{@render baseline(assessment.baseline)}</small>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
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
