<script lang="ts">
  import type { Snippet } from 'svelte';
  import { exactNumberFormatter, formatCalendarDate, formatNumber, t, type Locale } from '$lib/i18n';
  import { multiplyDecimal } from '../../../../../../../../packages/pricing/src/decimal.ts';
  import type { PageData } from './$types';

  const { prediction, locale, calendarDate, timestamp }: {
    prediction: PageData['transferPrediction'];
    locale: Locale;
    calendarDate: Snippet<[string]>;
    timestamp: Snippet<[string]>;
  } = $props();

  const { forecast, backtest } = $derived(prediction);
  const number = $derived(exactNumberFormatter(locale));
  const usd = $derived(exactNumberFormatter(locale, 'USD'));

  const unavailable = {
    unconfirmed_boundary: 'neonTransferForecast.unconfirmed',
    stale_evidence: 'neonTransferForecast.stale',
    incomplete_history: 'neonTransferForecast.incomplete',
    insufficient_days: 'neonTransferForecast.insufficient'
  } as const;

  const outcomes = {
    both_exceeded: 'neonTransferForecast.bothExceeded',
    both_within: 'neonTransferForecast.bothWithin',
    missed: 'neonTransferForecast.missed',
    false_alarm: 'neonTransferForecast.falseAlarm'
  } as const;

  function gigabytes(bytes: string): string {
    return formatNumber(locale, multiplyDecimal(bytes, '0.000000001'), {
      style: 'unit', unit: 'gigabyte', maximumFractionDigits: 18
    });
  }

  function percent(value: string): string {
    return formatNumber(locale, multiplyDecimal(value, '0.01'), {
      style: 'percent', maximumFractionDigits: 12
    });
  }

  function scenarioDate(date: string | null): string {
    return date ? formatCalendarDate(locale, date) : t(locale, 'neonTransferForecast.noCrossing');
  }

  function sampleDate(exclusiveEnd: string, daysBefore: number): string {
    const date = new Date(exclusiveEnd);
    date.setUTCDate(date.getUTCDate() - daysBefore);
    return date.toISOString().slice(0, 10);
  }
</script>

{#snippet fact(label: string, value: string)}
  <div>
    <dt>{label}</dt>
    <dd><bdi>{value}</bdi></dd>
  </div>
{/snippet}

{#snippet crossingDate(label: string, date: string | null)}
  <div>
    <dt>{label}</dt>
    <dd>
      {#if date}{@render calendarDate(date)}{:else}{t(locale, 'neonTransferForecast.noCrossing')}{/if}
    </dd>
  </div>
{/snippet}

{#if forecast}
  <section class="panel" aria-labelledby="neon-transfer-forecast-title" data-neon-transfer-forecast={forecast.state}>
    <header class="panel-heading">
      <h2 id="neon-transfer-forecast-title">{t(locale, 'neonTransferForecast.title')}</h2>
    </header>
    {#if forecast.state === 'ready'}
      <dl class="overview-facts">
        <div>
          <dt>{t(locale, 'neonTransferForecast.organizationOverage')}</dt>
          <dd data-neon-transfer-forecast-total={forecast.projectedOverage?.amount}>
            {#if forecast.projectedOverage}
              <bdi class="headline-value">{usd(forecast.projectedOverage.amount)}</bdi>
            {:else}
              {t(locale, 'neonTransferForecast.totalUnavailable')}
            {/if}
          </dd>
        </div>
        {@render fact(t(locale, 'neonTransferForecast.allowance'), gigabytes(forecast.allowanceBytes))}
        <div>
          <dt>{t(locale, 'neonFree.reset')}</dt>
          <dd>{@render timestamp(forecast.periodEnd)}</dd>
        </div>
      </dl>
      <dl class="overview-facts">
        <div>
          <dt>{t(locale, 'metric.periodStart')}</dt>
          <dd>{@render timestamp(forecast.periodStart)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'neonCycle.cutoff')}</dt>
          <dd>{@render timestamp(forecast.observedEnd)}</dd>
        </div>
        {@render fact(t(locale, 'neonCycle.observedDays'), number(String(forecast.observedDays)))}
        <div>
          <dt>{t(locale, 'neonTransferForecast.sampleDates')}</dt>
          <dd>
            {@render calendarDate(sampleDate(forecast.observedEnd, forecast.sampleDays))}
            <span>–</span>
            {@render calendarDate(sampleDate(forecast.observedEnd, 1))} UTC
          </dd>
        </div>
        {@render fact(t(locale, 'neonTransferForecast.remainingDays'), number(String(forecast.remainingDays)))}
        <div>
          <dt>{t(locale, 'neonCompute.observedAt')}</dt>
          <dd>{@render timestamp(forecast.observedAt)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'neonTransferForecast.boundaryChecked')}</dt>
          <dd>{@render timestamp(forecast.boundaryEvidenceAt)}</dd>
        </div>
        {@render fact(t(locale, 'neonTransferEstimate.rate'), usd(forecast.rate.amount))}
        <div>
          <dt>{t(locale, 'neonStorageEstimate.rateChecked')}</dt>
          <dd>{@render calendarDate(forecast.rateCheckedOn)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'neonCompute.rateSource')}</dt>
          <dd><a href={forecast.rateSourceUrl}>{t(locale, 'neonCompute.pricing')}</a></dd>
        </div>
      </dl>
      <p class="panel-note">{t(locale, 'neonTransferForecast.method', { days: number(String(forecast.sampleDays)) })}</p>
      {#each forecast.projects as project (project.id)}
        <section class="project" aria-labelledby={'neon-transfer-forecast-project-' + project.id}
          data-neon-transfer-forecast-project={project.id} data-transfer-state={project.state}>
          <h3 id={'neon-transfer-forecast-project-' + project.id}><bdi>{project.id}</bdi></h3>
          {#if project.state === 'ready'}
            <dl class="overview-facts">
              {@render fact(t(locale, 'neonFree.consumed'), percent(project.utilizationPercent))}
              {@render fact(t(locale, 'neonTransferForecast.observed'), gigabytes(project.observedBytes))}
              {@render fact(t(locale, 'neonFree.remaining'), gigabytes(project.remainingAllowanceBytes))}
              {@render fact(t(locale, 'forecast.usagePerDay'), gigabytes(project.dailyMeanBytes))}
              {#if project.observedExceedDate}
                {@render crossingDate(t(locale, 'neonTransferForecast.observedCrossing'), project.observedExceedDate)}
              {:else}
                {@render crossingDate(t(locale, 'neonTransferForecast.predictedCrossing'), project.predictedExceedDate)}
                {#if project.dateRange.earliest}
                  {@render fact(t(locale, 'neonTransferForecast.crossingRange'), t(locale, 'forecast.rangeAmounts', {
                    low: scenarioDate(project.dateRange.earliest), high: scenarioDate(project.dateRange.latest)
                  }))}
                {/if}
              {/if}
              {@render fact(t(locale, 'forecast.cycleOverage'), usd(project.projectedOverage.amount))}
              {@render fact(t(locale, 'neonTransferForecast.costRange'), t(locale, 'forecast.rangeAmounts', {
                low: usd(project.overageRange.low.amount), high: usd(project.overageRange.high.amount)
              }))}
            </dl>
          {:else}
            <p class="panel-note">{t(locale, 'neonTransferForecast.projectIncomplete')}</p>
          {/if}
        </section>
      {/each}
    {:else}
      <p class="panel-note status-note" role="status">{t(locale, unavailable[forecast.reason])}</p>
    {/if}
  </section>
{/if}

{#if backtest}
  <section class="panel" aria-labelledby="neon-transfer-backtest-title" data-neon-transfer-backtest>
    <header class="panel-heading">
      <h2 id="neon-transfer-backtest-title">{t(locale, 'neonTransferForecast.replay')}</h2>
    </header>
    <dl class="overview-facts">
      <div>
        <dt>{t(locale, 'metric.periodStart')}</dt>
        <dd>{@render timestamp(backtest.periodStart)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'metric.periodEnd')}</dt>
        <dd>{@render timestamp(backtest.periodEnd)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'neonTransferForecast.checkpoint')}</dt>
        <dd>{@render calendarDate(backtest.checkpointDate)} UTC</dd>
      </div>
      <div>
        <dt>{t(locale, 'neonCompute.observedAt')}</dt>
        <dd>{@render timestamp(backtest.observedAt)}</dd>
      </div>
      {@render fact(t(locale, 'neonTransferEstimate.rate'), usd(backtest.rate.amount))}
    </dl>
    <p class="panel-note">{t(locale, 'neonTransferForecast.replayMethod', { days: number(String(backtest.sampleDays)) })}</p>
    {#each backtest.projects as project (project.id)}
      <section class="project" aria-labelledby={'neon-transfer-backtest-project-' + project.id}
        data-neon-transfer-backtest-project={project.id} data-transfer-outcome={project.outcome}>
        <h3 id={'neon-transfer-backtest-project-' + project.id}><bdi>{project.id}</bdi></h3>
        <dl class="overview-facts">
          {@render fact(t(locale, 'neonTransferForecast.outcome'), t(locale, outcomes[project.outcome]))}
          {@render crossingDate(t(locale, 'neonTransferForecast.predictedCrossing'), project.predictedExceedDate)}
          {@render crossingDate(t(locale, 'neonTransferForecast.observedCrossing'), project.actualExceedDate)}
          {#if project.absoluteDayError !== null}
            {@render fact(t(locale, 'neonTransferForecast.dayError'), number(String(project.absoluteDayError)))}
          {/if}
          {@render fact(t(locale, 'forecast.cycleOverage'), usd(project.predictedOverage.amount))}
          {@render fact(t(locale, 'neonTransferForecast.measuredOverage'), usd(project.actualOverage.amount))}
          {@render fact(t(locale, 'neonTransferForecast.costError'), usd(project.absoluteCostError.amount))}
        </dl>
      </section>
    {/each}
  </section>
{/if}

<style>
  .project { border-block-start: 1px solid var(--border); }
  .project h3 { margin: 0; padding: .8rem 1rem 0; overflow-wrap: anywhere; }
  .project .panel-note, .status-note { margin-block-start: .8rem; }
</style>
