<script lang="ts">
  import { formatCalendarDate, t, type Locale } from '$lib/i18n';
  import type { loadCurrentForecasts } from '$lib/server/forecasts';
  import MonthForecastAccuracy from './MonthForecastAccuracy.svelte';

  let { locale, coverage, selected, invalid, historyHref, overview = false, hasRow = false }: {
    locale: Locale;
    coverage: Awaited<ReturnType<typeof loadCurrentForecasts>>['aimlapiCoverage'];
    selected?: string;
    invalid: boolean;
    historyHref?: string | null;
    overview?: boolean;
    hasRow?: boolean;
  } = $props();

  const states = {
    no_connection: 'forecast.aimlapiConnectionMissing',
    ambiguous_scope: 'forecast.aimlapiAmbiguous',
    waiting_for_period: 'forecast.aimlapiWaiting',
    unavailable: 'forecast.aimlapiUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  let noteClass = $derived(overview ? 'secondary' : 'panel-note');
  let dateList = $derived(new Intl.ListFormat(locale));
  let expectedDay = $derived(coverage.expectedThrough
    ? new Date(Date.parse(coverage.expectedThrough) - 86_400_000).toISOString().slice(0, 10) : null);
  let costsHref = $derived.by(() => {
    const connection = selected ?? coverage.connection?.id;
    const query = connection ? '?aimlapiForecastConnection=' + encodeURIComponent(connection) : '';
    return '/costs' + query + '#aimlapi-forecast-scope';
  });
</script>

{#if invalid}
  <p class={noteClass} role="status" data-aimlapi-forecast-invalid-selection>{t(locale, 'forecast.aimlapiInvalidSelection')}</p>
{:else}
  {#if coverage.state !== 'ready' && (coverage.state !== 'unavailable' || !coverage.missingDates.length)}
    <p class={noteClass} role="status">{t(locale, states[coverage.state])}</p>
  {/if}
  {#if coverage.connection}
    <p class={noteClass}>{t(locale, 'forecast.aimlapiPolicy')}</p>
    {#if expectedDay && !hasRow}
      <p class={noteClass}>{t(locale, 'forecast.aimlapiExpectedDay')} ·
        <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
      </p>
    {/if}
    {#if coverage.missingDates.length}
      <p class={noteClass} role="status" data-aimlapi-forecast-missing-dates={coverage.missingDates.join(',')}>
        {t(locale, 'forecast.aimlapiMissingDays')} ·
        {dateList.format(coverage.missingDates.map(date => formatCalendarDate(locale, date)))}
      </p>
    {/if}
    {#if historyHref}
      <p class={noteClass}>
        <a href={historyHref}>{t(locale, 'history.title')} · {coverage.connection.label}</a>
      </p>
    {:else if !hasRow && !overview}
      <p class={noteClass}>
        <a href={'/connections/' + encodeURIComponent(coverage.connection.id)}>{coverage.connection.label}</a>
      </p>
    {/if}
    <MonthForecastAccuracy {locale} provider="aimlapi" backtests={coverage.lastMonthBacktests} />
  {/if}
{/if}
{#if overview && (invalid || coverage.state !== 'ready' || !hasRow)}
  <p class={noteClass}>
    <a href={costsHref}>
      {t(locale, coverage.state === 'ambiguous_scope' || invalid ? 'forecast.aimlapiConnection' : 'forecast.details')}
      {#if coverage.connection} · {coverage.connection.label}{/if}
    </a>
  </p>
{/if}

<style>
  .secondary { color: var(--text-muted); font-size: .8125rem; font-weight: 400; }
</style>
