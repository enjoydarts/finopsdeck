<script lang="ts">
  import { formatCalendarDate, t, type Locale } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import type { loadCurrentForecasts } from '$lib/server/forecasts';

  let { locale, coverage, selected, invalid, hasRow, overview = false }: {
    locale: Locale;
    coverage: Awaited<ReturnType<typeof loadCurrentForecasts>>['vercelCoverage'];
    selected?: string;
    invalid: boolean;
    hasRow: boolean;
    overview?: boolean;
  } = $props();

  const stateLabels = {
    no_connection: 'forecast.vercelConnectionMissing',
    ambiguous_scope: 'forecast.vercelAmbiguous',
    waiting_for_period: 'forecast.vercelWaiting',
    unavailable: 'forecast.vercelUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const lastIncludedDay = (end: string) => new Date(Date.parse(end) - 86_400_000).toISOString().slice(0, 10);
  let noteClass = $derived(overview ? 'secondary' : 'panel-note');
  let period = $derived(coverage.reportingPeriod);
  let expectedDay = $derived(coverage.expectedThrough ? lastIncludedDay(coverage.expectedThrough) : null);
  let dateList = $derived(new Intl.ListFormat(locale));
  const formatDates = (dates: string[]) => dateList.format(dates.map(date => formatCalendarDate(locale, date)));
</script>

{#if invalid}
  <p class={noteClass} role="status" data-vercel-forecast-invalid-selection>{t(locale, 'forecast.vercelInvalidSelection')}</p>
{:else if coverage.state !== 'ready' &&
  (coverage.state !== 'unavailable' || (!coverage.missingDates.length && !coverage.adjustmentDates.length))}
  <p class={noteClass} role="status">{t(locale, stateLabels[coverage.state])}</p>
{/if}
{#if coverage.state !== 'no_connection'}
  {#if !hasRow}
    {@const end = lastIncludedDay(period.periodEnd)}
    <p class={noteClass}>
      {providerText(locale, 'vercel', 'name')} ·
      <time datetime={period.periodStart}>{formatCalendarDate(locale, period.periodStart)}</time>
      – <time datetime={end}>{formatCalendarDate(locale, end)}</time> · {period.timeZone}
    </p>
  {/if}
  {#if coverage.connection}
    <p class={noteClass}>{t(locale, 'forecast.vercelPolicy')}</p>
    {#if expectedDay}
      {@const sourceQuery = new URLSearchParams({
        connection: coverage.connection.id, section: 'billing', from: period.periodStart, to: expectedDay
      })}
      <p class={noteClass}>
        {#if coverage.state !== 'ready' || !hasRow || coverage.missingDates.includes(expectedDay)}
          {t(locale, 'forecast.vercelExpectedDay')} · <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
          · {period.timeZone} ·
        {/if}
        <a href={'/dashboards/vercel?' + sourceQuery}>{t(locale, 'costChanges.source')} · {coverage.connection.label}</a>
      </p>
    {:else}
      <p class={noteClass}>
        <a href={'/connections/' + encodeURIComponent(coverage.connection.id)}>{coverage.connection.label}</a>
      </p>
    {/if}
  {/if}
  {#if coverage.missingDates.length}
    <p class={noteClass} role="status" data-vercel-forecast-missing-dates={coverage.missingDates.join(',')}>
      {t(locale, 'forecast.vercelMissingDays')} · {formatDates(coverage.missingDates)}
    </p>
  {/if}
  {#if coverage.adjustmentDates.length}
    <p class={noteClass} role="status" data-vercel-forecast-adjustment-dates={coverage.adjustmentDates.join(',')}>
      {t(locale, 'forecast.vercelAdjustmentDays')} · {formatDates(coverage.adjustmentDates)}
    </p>
  {/if}
{/if}
{#if overview && (coverage.state !== 'ready' || !hasRow)}
  {@const connectionId = selected ?? coverage.connection?.id}
  {@const query = connectionId ? '?vercelForecastConnection=' + encodeURIComponent(connectionId) : ''}
  <p class={noteClass}>
    <a href={'/costs' + query + '#vercel-forecast-scope'}>
      {t(locale, coverage.state === 'ambiguous_scope' ? 'forecast.vercelConnection' : 'forecast.details')}
    </a>
  </p>
{/if}

<style>
  .secondary { color: var(--text-muted); font-size: .8125rem; font-weight: 400; }
</style>
