<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import { providerText } from '$lib/providers';
  import type { loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';

  let { locale, report, choices, selected, invalidSelection, scopeParams }: {
    locale: Locale;
    report: Awaited<ReturnType<typeof loadMonthlyForecastWithContracts>>;
    choices: { id: string; label: string }[];
    selected?: string;
    invalidSelection: boolean;
    scopeParams: [string, string][];
  } = $props();

  const reasonKeys = {
    insufficient_days: 'forecast.insufficient',
    incomplete_history: 'forecast.incomplete',
    mixed_currencies: 'metric.unavailable',
    stale_history: 'forecast.stale'
  } as const;
  const ociStates = {
    no_connection: 'forecast.ociConnectionMissing',
    ambiguous_scope: 'forecast.ociAmbiguous',
    waiting_for_period: 'forecast.ociWaiting',
    unavailable: 'forecast.ociUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  let ociCoverage = $derived(report.ociCoverage);
  let showExpectedDay = $derived(ociCoverage.state === 'unavailable' || ociCoverage.unavailableCurrencies.length > 0 ||
    report.rows.some(row => row.providerId === 'oci' && row.forecast === null));
  let currencyList = $derived(new Intl.ListFormat(locale));
  let retainedQuery = $derived(new URLSearchParams(scopeParams).toString());
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', timeZone: 'UTC' }));
  let hasFixedCosts = $derived(report.rows.some(row => row.fixedCosts !== null));
  const lastIncludedDay = (end: string) => new Date(Date.parse(end) - 86_400_000).toISOString().slice(0, 10);
  const money = ({ amount, currency }: { amount: string; currency: string }) => formatAlertValue(locale, amount, currency, 'money');
</script>

<section class="panel" aria-labelledby="forecast-title" data-oci-forecast-state={ociCoverage.state}>
  <header class="panel-heading">
    <h2 id="forecast-title">{t(locale, 'forecast.title')}</h2>
    <time datetime={report.periodStart}>{monthFormat.format(new Date(report.periodStart))}</time>
  </header>
  <p class="panel-note">{t(locale, 'forecast.description')}</p>
  {#if hasFixedCosts}<p class="panel-note">{t(locale, 'contracts.forecastHelp')}</p>{/if}
  {#if choices.length || selected || invalidSelection}
    <form method="GET" action="/costs#forecast-title" class="scope-picker">
      {#each scopeParams as field (field)}
        <input type="hidden" name={field[0]} value={field[1]} />
      {/each}
      {#if choices.length}
        <label class="field">
          <span>{t(locale, 'forecast.ociConnection')}</span>
          <select name="forecastConnection" value={choices.some(choice => choice.id === selected) ? selected : ''} required>
            <option value="" disabled>{t(locale, 'common.connection')}</option>
            {#each choices as connection (connection.id)}
              <option value={connection.id}>{connection.label}</option>
            {/each}
          </select>
        </label>
        <button class="button button-secondary" type="submit">{t(locale, 'common.apply')}</button>
      {/if}
      {#if selected || invalidSelection}
        <a href={'/costs' + (retainedQuery ? '?' + retainedQuery : '') + '#forecast-title'}>{t(locale, 'common.clear')}</a>
      {/if}
    </form>
  {/if}
  {#if invalidSelection}
    <p class="panel-note" role="status">{t(locale, 'error.invalidForm')}</p>
  {/if}
  {#if !report.truncated && ociCoverage.unavailableCurrencies.length}
    <p class="panel-note" role="status" data-oci-unavailable-currencies={ociCoverage.unavailableCurrencies.join(',')}>
      {t(locale, 'forecast.ociUnavailableCurrencies', { currencies: currencyList.format(ociCoverage.unavailableCurrencies) })}
      {#if ociCoverage.state === 'unavailable' && ociCoverage.connection}
        <a href={'/connections/' + encodeURIComponent(ociCoverage.connection.id)}>{ociCoverage.connection.label}</a>
      {/if}
    </p>
  {:else if ociCoverage.state !== 'ready' && (ociCoverage.state !== 'no_connection' || selected) && !report.truncated}
    <p class="panel-note" role="status">
      {t(locale, ociCoverage.state === 'ambiguous_scope' && choices.length > 1 && !selected
        ? 'forecast.ociChoose' : ociStates[ociCoverage.state])}
      {#if ociCoverage.connection}
        <a href={'/connections/' + encodeURIComponent(ociCoverage.connection.id)}>{ociCoverage.connection.label}</a>
      {/if}
    </p>
  {/if}
  {#if !report.truncated && showExpectedDay && ociCoverage.expectedThrough}
    {@const expectedDay = lastIncludedDay(ociCoverage.expectedThrough)}
    <p class="panel-note">{t(locale, 'forecast.ociExpectedDay')} ·
      <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
    </p>
  {/if}
  {#if report.truncated}
    <p class="panel-empty">{t(locale, 'forecast.tooMany')}</p>
  {:else if !report.rows.length}
    {#if ociCoverage.state === 'ready' || (ociCoverage.state === 'no_connection' && !selected)}
      <p class="panel-empty">{t(locale, 'forecast.empty')}</p>
    {/if}
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
    <div class="table-scroll" role="region" aria-labelledby="forecast-title" tabindex="0">
      <table>
        <thead>
          <tr>
            <th scope="col">{t(locale, 'common.connection')}</th>
            <th scope="col">{t(locale, 'metric.metric')}</th>
            <th scope="col">{t(locale, 'forecast.observedThrough')}</th>
            <th scope="col">{t(locale, 'metric.days')}</th>
            <th scope="col">{t(locale, 'metric.forecast')}</th>
            {#if hasFixedCosts}<th scope="col">{t(locale,'contracts.monthEndTotal')}</th>{/if}
            <th scope="col">{t(locale, 'forecast.scenarioRange')}</th>
            <th scope="col">{t(locale, 'forecast.backtestError')}</th>
          </tr>
        </thead>
        <tbody>
          {#each report.rows as row (JSON.stringify([row.connectionId, row.resourceId, row.metricId, row.currency]))}
            {@const range = row.fixedCosts ? row.fixedCosts.scenarioRange : row.scenarioRange}
            {@const lastDay = lastIncludedDay(row.observedThrough)}
            <tr data-forecast-provider={row.providerId} data-forecast-connection={row.connectionId}
              data-forecast-currency={row.currency} data-forecast-method={row.method} data-forecast-amount={row.forecast?.amount}>
              <td><a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a></td>
              <td>
                {providerText(locale, row.providerId, row.metricId)}
                <span class="table-secondary">{row.currency} ·
                  {t(locale, row.method === 'utc_daily_reported_cost_run_rate' ? 'forecast.reportedCostEstimate' : 'dashboard.forecastVariable')}
                </span>
                <span class="table-secondary">
                  <a href={row.sourceRef} aria-label={t(locale, 'common.docs') + ' · ' + providerText(locale, row.providerId, 'name')}>
                    {t(locale, 'common.docs')}
                  </a>
                </span>
              </td>
              <td><time datetime={lastDay}>{formatCalendarDate(locale, lastDay)}</time>
                <span class="table-secondary">{t(locale,'common.updated')} ·
                  <time datetime={row.lastObservedAt}>{formatDateTime(locale,'UTC',row.lastObservedAt)}</time>
                </span>
              </td>
              <td>{formatNumber(locale,row.observedDays)}</td>
              <td>{row.forecast
                ? money(row.forecast)
                : t(locale, row.reason === 'projected' ? 'metric.unavailable' : reasonKeys[row.reason])}</td>
              {#if hasFixedCosts}
                <td>
                  {#if row.fixedCosts}
                    {#if row.fixedCosts.monthEndTotal}
                      {money(row.fixedCosts.monthEndTotal)}
                    {:else}
                      {t(locale,row.fixedCosts.unresolved === 0 ? 'metric.unavailable' : 'contracts.review')}
                    {/if}
                    {#if row.fixedCosts.billed && row.fixedCosts.scheduled}
                      <span class="table-secondary">{t(locale,'contracts.billed')} · {money(row.fixedCosts.billed)}</span>
                      <span class="table-secondary">{t(locale,'contracts.scheduled')} · {money(row.fixedCosts.scheduled)}</span>
                    {/if}
                  {:else}{t(locale,'common.emptyValue')}{/if}
                </td>
              {/if}
              <td>{range
                ? t(locale,'forecast.rangeAmounts',{ low: money(range.low), high: money(range.high) })
                : t(locale,'common.emptyValue')}</td>
              <td>{#if row.backtest}
                {money(row.backtest.meanAbsoluteError)}
                <span class="table-secondary">{t(locale,'forecast.backtestDays',{count:formatNumber(locale,row.backtest.scoredDays)})}</span>
              {:else}{t(locale,'common.emptyValue')}{/if}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>

<style>
  .scope-picker { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem 1rem; padding: .8rem 1rem; }
  .scope-picker label { max-inline-size: 100%; }
</style>
