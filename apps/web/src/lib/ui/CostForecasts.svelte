<script lang="ts">
  import { formatCalendarDate, formatDateTime, formatNumber, t, type Locale } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import { providerText } from '$lib/providers';
  import type { loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';
  import AimlapiForecastCoverage from './AimlapiForecastCoverage.svelte';
  import MonthForecastAccuracy from './MonthForecastAccuracy.svelte';
  import CloudflareNativeCycleForecast from './CloudflareNativeCycleForecast.svelte';
  import VercelForecastCoverage from './VercelForecastCoverage.svelte';

  type ScopePicker = {
    choices: { id: string; label: string }[];
    selected?: string;
    invalid: boolean;
    params: [string, string][];
  };

  let { locale, report, choices, selected, invalidSelection, scopeParams, openaiScope, anthropicScope, cloudflareScope,
    moonshotScope, githubScope, openrouterScope, vercelScope, aimlapiScope }: {
    locale: Locale;
    report: Awaited<ReturnType<typeof loadMonthlyForecastWithContracts>>;
    choices: { id: string; label: string }[];
    selected?: string;
    invalidSelection: boolean;
    scopeParams: [string, string][];
    openaiScope: ScopePicker;
    anthropicScope: ScopePicker;
    cloudflareScope: ScopePicker & { historyHref: string | null };
    moonshotScope: ScopePicker;
    githubScope: ScopePicker;
    openrouterScope: ScopePicker & { historyHref: string | null };
    vercelScope: ScopePicker;
    aimlapiScope: ScopePicker & { historyHref: string | null };
  } = $props();

  const reasonKeys = {
    insufficient_days: 'forecast.insufficient',
    incomplete_history: 'forecast.incomplete',
    mixed_currencies: 'metric.unavailable',
    stale_history: 'forecast.stale',
    adjustments_present: 'forecast.openrouterAdjustments'
  } as const;
  const ociStates = {
    no_connection: 'forecast.ociConnectionMissing',
    ambiguous_scope: 'forecast.ociAmbiguous',
    waiting_for_period: 'forecast.ociWaiting',
    unavailable: 'forecast.ociUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const openaiStates = {
    no_connection: 'forecast.openaiConnectionMissing',
    ambiguous_scope: 'forecast.openaiAmbiguous',
    unavailable: 'forecast.openaiUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const anthropicStates = {
    no_connection: 'forecast.anthropicConnectionMissing',
    ambiguous_scope: 'forecast.anthropicAmbiguous',
    unavailable: 'forecast.anthropicUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const cloudflareStates = {
    ambiguous_scope: 'forecast.cloudflareAmbiguous',
    unavailable: 'forecast.cloudflareUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const moonshotStates = {
    ambiguous_scope: 'forecast.moonshotAmbiguous',
    waiting_for_period: 'forecast.moonshotWaiting',
    unavailable: 'forecast.moonshotUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const githubStates = {
    no_connection: 'forecast.githubConnectionMissing',
    ambiguous_scope: 'forecast.githubAmbiguous',
    waiting_for_period: 'forecast.githubWaiting',
    unavailable: 'forecast.githubUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const openrouterStates = {
    no_connection: 'forecast.openrouterConnectionMissing',
    ambiguous_scope: 'forecast.openrouterAmbiguous',
    waiting_for_period: 'forecast.openrouterWaiting',
    unavailable: 'forecast.openrouterUnavailable',
    too_many: 'forecast.tooMany'
  } as const;
  const methodKeys = {
    utc_daily_usage_run_rate: 'dashboard.forecastVariable',
    utc_daily_reported_cost_run_rate: 'forecast.reportedCostEstimate',
    utc_daily_metered_cost_run_rate: 'forecast.meteredCostEstimate',
    shanghai_daily_reported_cost_run_rate: 'forecast.reportedCostEstimate',
    pacific_daily_billed_cost_run_rate: 'forecast.vercelBilledCostEstimate'
  } as const;
  const calendarTimeZone = 'UTC';
  let ociCoverage = $derived(report.ociCoverage);
  let openaiCoverage = $derived(report.openaiCoverage);
  let anthropicCoverage = $derived(report.anthropicCoverage);
  let cloudflareCoverage = $derived(report.cloudflareCoverage);
  let moonshotCoverage = $derived(report.moonshotCoverage);
  let githubCoverage = $derived(report.githubCoverage);
  let openrouterCoverage = $derived(report.openrouterCoverage);
  let vercelCoverage = $derived(report.vercelCoverage);
  let aimlapiCoverage = $derived(report.aimlapiCoverage);
  let hasLocalCoverage = $derived(moonshotCoverage.state !== 'no_connection' || vercelCoverage.state !== 'no_connection');
  let showUtcPeriod = $derived(!hasLocalCoverage ||
    [ociCoverage, openaiCoverage, anthropicCoverage, cloudflareCoverage, githubCoverage, openrouterCoverage, aimlapiCoverage]
      .some(coverage => coverage.state !== 'no_connection') ||
    report.rows.some(row => !row.reportingPeriod));
  let cloudflareSubscriptionScopeUnavailable = $derived(cloudflareCoverage.subscriptionScopeUnavailableCurrencies ?? []);
  let cloudflareUnavailable = $derived(cloudflareCoverage.unavailableCurrencies.filter(currency =>
    !cloudflareCoverage.misalignedCurrencies.includes(currency) && !cloudflareSubscriptionScopeUnavailable.includes(currency)));
  let showExpectedDay = $derived(ociCoverage.state === 'unavailable' || ociCoverage.unavailableCurrencies.length > 0 ||
    report.rows.some(row => row.providerId === 'oci' && row.forecast === null));
  let currencyList = $derived(new Intl.ListFormat(locale));
  const formattedDates = (dates: string[]) => currencyList.format(dates.map(date => formatCalendarDate(locale, date)));
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', timeZone: calendarTimeZone }));
  let hasFixedCosts = $derived(report.rows.some(row => row.fixedCosts !== null));
  let hasLocalPeriod = $derived(report.rows.some(row => row.reportingPeriod));
  const lastIncludedDay = (end: string) => new Date(Date.parse(end) - 86_400_000).toISOString().slice(0, 10);
  const money = ({ amount, currency }: { amount: string; currency: string }) => formatAlertValue(locale, amount, currency, 'money');
</script>

{#snippet reportingPeriod(period: NonNullable<(typeof report.rows)[number]['reportingPeriod']>)}
  {@const end = lastIncludedDay(period.periodEnd)}
  <time datetime={period.periodStart}>{formatCalendarDate(locale, period.periodStart)}</time>
  – <time datetime={end}>{formatCalendarDate(locale, end)}</time> · {period.timeZone}
{/snippet}

{#snippet scopePicker(
  parameter: 'forecastConnection' | 'openaiForecastConnection' | 'cloudflareForecastConnection' | 'moonshotForecastConnection' |
    'githubForecastConnection' | 'openrouterForecastConnection' | 'vercelForecastConnection' | 'anthropicForecastConnection' |
    'aimlapiForecastConnection',
  label: 'forecast.ociConnection' | 'forecast.openaiConnection' | 'forecast.cloudflareConnection' | 'forecast.moonshotConnection' |
    'forecast.githubConnection' | 'forecast.openrouterConnection' | 'forecast.vercelConnection' | 'forecast.anthropicConnection' |
    'forecast.aimlapiConnection',
  scope: ScopePicker)}
  {#if scope.choices.length || scope.selected || scope.invalid}
    {@const retainedQuery = new URLSearchParams(scope.params).toString()}
    {@const fragment = parameter === 'githubForecastConnection' ? '#github-forecast-scope'
      : parameter === 'openrouterForecastConnection' ? '#openrouter-forecast-scope'
      : parameter === 'anthropicForecastConnection' ? '#anthropic-forecast-scope'
      : parameter === 'aimlapiForecastConnection' ? '#aimlapi-forecast-scope'
      : parameter === 'vercelForecastConnection' ? '#vercel-forecast-scope' : '#forecast-title'}
    <form method="GET" action={'/costs' + fragment} class="scope-picker">
      {#each scope.params as field (field)}
        <input type="hidden" name={field[0]} value={field[1]} />
      {/each}
      {#if scope.choices.length}
        <label class="field">
          <span>{t(locale, label)}</span>
          <select name={parameter} value={scope.choices.some(choice => choice.id === scope.selected) ? scope.selected : ''} required>
            <option value="" disabled>{t(locale, 'common.connection')}</option>
            {#each scope.choices as connection (connection.id)}
              <option value={connection.id}>{connection.label}</option>
            {/each}
          </select>
        </label>
        <button class="button button-secondary" type="submit">{t(locale, 'common.apply')}</button>
      {/if}
      {#if scope.selected || scope.invalid}
        <a href={'/costs' + (retainedQuery ? '?' + retainedQuery : '') + fragment}
          aria-label={t(locale, 'common.clear') + ' · ' + t(locale, label)}>{t(locale, 'common.clear')}</a>
      {/if}
    </form>
  {/if}
{/snippet}

<section class="panel" aria-labelledby="forecast-title" data-oci-forecast-state={ociCoverage.state}
  data-openai-forecast-state={openaiCoverage.state} data-anthropic-forecast-state={anthropicCoverage.state}
  data-cloudflare-forecast-state={cloudflareCoverage.state}
  data-moonshot-forecast-state={moonshotCoverage.state} data-github-forecast-state={githubCoverage.state}
  data-openrouter-forecast-state={openrouterCoverage.state} data-vercel-forecast-state={vercelCoverage.state}
  data-aimlapi-forecast-state={aimlapiCoverage.state}>
  <header class="panel-heading">
    <h2 id="forecast-title">{t(locale, 'forecast.title')}</h2>
    {#if showUtcPeriod}
      <span><time datetime={report.periodStart}>{monthFormat.format(new Date(report.periodStart))}</time>
        {#if hasLocalCoverage || [anthropicCoverage, githubCoverage, openrouterCoverage, aimlapiCoverage]
          .some(coverage => coverage.state !== 'no_connection')}
          · {calendarTimeZone}
        {/if}
      </span>
    {/if}
  </header>
  <p class="panel-note">{t(locale, hasLocalCoverage ? 'forecast.calendarDescription' : 'forecast.description')}</p>
  {#if hasFixedCosts}<p class="panel-note">{t(locale, 'contracts.forecastHelp')}</p>{/if}
  {@render scopePicker('forecastConnection', 'forecast.ociConnection', {choices, selected, invalid: invalidSelection, params: scopeParams})}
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
  {#if !invalidSelection}
    <MonthForecastAccuracy {locale} provider="oci" backtests={ociCoverage.lastMonthBacktests} />
  {/if}
  {@render scopePicker('openaiForecastConnection', 'forecast.openaiConnection', openaiScope)}
  {#if openaiScope.invalid}
    <p class="panel-note" role="status">{t(locale, 'forecast.openaiInvalidSelection')}</p>
  {/if}
  {#if !report.truncated && openaiCoverage.state !== 'no_connection'}
    {#if openaiCoverage.state !== 'ready' && openaiCoverage.state !== 'waiting_for_period'}
      <p class="panel-note" role="status">
        {t(locale, openaiStates[openaiCoverage.state])}
        {#if openaiCoverage.connection}
          <a href={'/connections/' + encodeURIComponent(openaiCoverage.connection.id)}>{openaiCoverage.connection.label}</a>
        {/if}
      </p>
    {/if}
    {#if openaiCoverage.unavailableCurrencies.length}
      <p class="panel-note" role="status" data-openai-unavailable-currencies={openaiCoverage.unavailableCurrencies.join(',')}>
        {t(locale, 'forecast.openaiUnavailableCurrencies')} · {currencyList.format(openaiCoverage.unavailableCurrencies)}
      </p>
    {/if}
    <p class="panel-note" role={openaiCoverage.state === 'waiting_for_period' ? 'status' : undefined}>
      {t(locale, 'forecast.openaiPolicy')}
    </p>
    {#if openaiCoverage.expectedThrough}
      {@const expectedDay = lastIncludedDay(openaiCoverage.expectedThrough)}
      <p class="panel-note">{t(locale, 'forecast.openaiExpectedDay')} ·
        <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
      </p>
    {/if}
  {:else if !report.truncated && openaiScope.selected}
    <p class="panel-note" role="status">{t(locale, openaiStates.no_connection)}</p>
  {/if}
  {#if !openaiScope.invalid}
    <MonthForecastAccuracy {locale} provider="openai" backtests={openaiCoverage.lastMonthBacktests} />
  {/if}
  {#if anthropicCoverage.state !== 'no_connection' || anthropicScope.selected || anthropicScope.invalid}
    <div id="anthropic-forecast-scope">
      {@render scopePicker('anthropicForecastConnection', 'forecast.anthropicConnection', anthropicScope)}
      {#if anthropicScope.invalid}
        <p class="panel-note" role="status" data-anthropic-forecast-invalid-selection>
          {t(locale, 'forecast.anthropicInvalidSelection')}
        </p>
      {:else if !report.truncated}
        {#if anthropicCoverage.state !== 'ready' && anthropicCoverage.state !== 'waiting_for_period'}
          <p class="panel-note" role="status">{t(locale, anthropicStates[anthropicCoverage.state])}</p>
        {/if}
        {#if anthropicCoverage.unavailableCurrencies.length}
          <p class="panel-note" role="status" data-anthropic-unavailable-currencies={anthropicCoverage.unavailableCurrencies.join(',')}>
            {t(locale, 'forecast.anthropicUnavailableCurrencies')} · {currencyList.format(anthropicCoverage.unavailableCurrencies)}
          </p>
        {/if}
        {#if anthropicCoverage.connection}
          <p class="panel-note">
            <a href={'/connections/' + encodeURIComponent(anthropicCoverage.connection.id)}>{anthropicCoverage.connection.label}</a>
          </p>
          <p class="panel-note" role={anthropicCoverage.state === 'waiting_for_period' ? 'status' : undefined}>
            {t(locale, 'forecast.anthropicPolicy')}
          </p>
        {/if}
        {#if anthropicCoverage.expectedThrough}
          {@const expectedDay = lastIncludedDay(anthropicCoverage.expectedThrough)}
          <p class="panel-note">{t(locale, 'forecast.anthropicExpectedDay')} ·
            <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
          </p>
        {/if}
      {/if}
      {#if !anthropicScope.invalid && anthropicCoverage.state !== 'no_connection' && anthropicCoverage.connection &&
        (!anthropicScope.selected || anthropicScope.selected === anthropicCoverage.connection.id)}
        <MonthForecastAccuracy {locale} provider="anthropic" backtests={anthropicCoverage.lastMonthBacktests} />
      {/if}
    </div>
  {/if}
  {@render scopePicker('cloudflareForecastConnection', 'forecast.cloudflareConnection', cloudflareScope)}
  {#if cloudflareScope.invalid}
    <p class="panel-note" role="status">{t(locale, 'forecast.cloudflareInvalidSelection')}</p>
  {/if}
  {#if !report.truncated && cloudflareCoverage.state !== 'no_connection'}
    {#if cloudflareCoverage.state !== 'ready' && cloudflareCoverage.state !== 'waiting_for_period' &&
      (cloudflareCoverage.state !== 'unavailable' || (!cloudflareUnavailable.length &&
        !cloudflareCoverage.misalignedCurrencies.length && !cloudflareSubscriptionScopeUnavailable.length))}
      <p class="panel-note" role="status">{t(locale, cloudflareStates[cloudflareCoverage.state])}</p>
    {/if}
    {#if cloudflareUnavailable.length}
      <p class="panel-note" role="status" data-cloudflare-unavailable-currencies={cloudflareUnavailable.join(',')}>
        {t(locale, 'forecast.cloudflareUnavailableCurrencies')} · {currencyList.format(cloudflareUnavailable)}
      </p>
    {/if}
    {#if cloudflareCoverage.misalignedCurrencies.length}
      <p class="panel-note" role="status" data-cloudflare-misaligned-currencies={cloudflareCoverage.misalignedCurrencies.join(',')}>
        {t(locale, 'forecast.cloudflareMisalignedCurrencies')} · {currencyList.format(cloudflareCoverage.misalignedCurrencies)}
      </p>
    {/if}
    {#if cloudflareSubscriptionScopeUnavailable.length}
      <p class="panel-note" role="status" data-cloudflare-subscription-scope-unavailable={cloudflareSubscriptionScopeUnavailable.join(',')}>
        {t(locale, 'forecast.cloudflareSubscriptionScopeUnavailable', { currencies: currencyList.format(cloudflareSubscriptionScopeUnavailable) })}
      </p>
    {/if}
    {#if cloudflareCoverage.connection && (cloudflareScope.historyHref || cloudflareCoverage.state === 'unavailable')}
      <p class="panel-note">
        {#if cloudflareScope.historyHref}
          <a href={cloudflareScope.historyHref}>{t(locale, 'history.title')} · {cloudflareCoverage.connection.label}</a>
        {:else}
          <a href={'/connections/' + encodeURIComponent(cloudflareCoverage.connection.id)}>{cloudflareCoverage.connection.label}</a>
        {/if}
      </p>
    {/if}
    <p class="panel-note" role={cloudflareCoverage.state === 'waiting_for_period' ? 'status' : undefined}>
      {t(locale, 'forecast.cloudflarePolicy')}
    </p>
    {#if cloudflareCoverage.expectedThrough}
      {@const expectedDay = lastIncludedDay(cloudflareCoverage.expectedThrough)}
      <p class="panel-note">{t(locale, 'forecast.cloudflareExpectedDay')} ·
        <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
      </p>
    {/if}
  {:else if !report.truncated && cloudflareScope.selected}
    <p class="panel-note" role="status">{t(locale, 'forecast.cloudflareConnectionMissing')}</p>
  {/if}
  {#if !cloudflareScope.invalid}
    <MonthForecastAccuracy {locale} provider="cloudflare" backtests={cloudflareCoverage.lastMonthBacktests} />
  {/if}
  {#if report.cloudflareBillingCycle}
    <div class="native-cycle-report">
      <CloudflareNativeCycleForecast {locale} cycle={report.cloudflareBillingCycle} id="cloudflare-native-cycle-costs-title" />
    </div>
  {/if}
  {@render scopePicker('moonshotForecastConnection', 'forecast.moonshotConnection', moonshotScope)}
  {#if moonshotScope.invalid}
    <p class="panel-note" role="status">{t(locale, 'forecast.moonshotInvalidSelection')}</p>
  {/if}
  {#if !report.truncated && moonshotCoverage.state !== 'no_connection'}
    <p class="panel-note">
      {providerText(locale, 'moonshot', 'name')} · {@render reportingPeriod(moonshotCoverage.reportingPeriod)}
    </p>
    {#if moonshotCoverage.state !== 'ready'}
      <p class="panel-note" role="status">{t(locale, moonshotStates[moonshotCoverage.state])}</p>
    {/if}
    {#if moonshotCoverage.unavailableCurrencies.length}
      <p class="panel-note" role="status" data-moonshot-unavailable-currencies={moonshotCoverage.unavailableCurrencies.join(',')}>
        {t(locale, 'forecast.moonshotUnavailableCurrencies')} · {currencyList.format(moonshotCoverage.unavailableCurrencies)}
      </p>
    {/if}
    <p class="panel-note">{t(locale, 'forecast.moonshotPolicy')}</p>
    {#if moonshotCoverage.expectedThrough}
      {@const expectedDay = lastIncludedDay(moonshotCoverage.expectedThrough)}
      <p class="panel-note">{t(locale, 'forecast.moonshotExpectedDay')} ·
        <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time> · {moonshotCoverage.reportingPeriod.timeZone}
        {#if moonshotCoverage.state === 'ready' && moonshotCoverage.connection}
          · <a href={'/dashboards/moonshot?' + new URLSearchParams({
            connection: moonshotCoverage.connection.id, section: 'billing',
            from: moonshotCoverage.reportingPeriod.periodStart, to: expectedDay
          })}>{t(locale, 'costChanges.source')}</a>
        {/if}
      </p>
    {/if}
    {#if moonshotCoverage.connection && moonshotCoverage.state !== 'ready'}
      <p class="panel-note">
        <a href={'/connections/' + encodeURIComponent(moonshotCoverage.connection.id)}>{moonshotCoverage.connection.label}</a>
      </p>
    {/if}
  {:else if !report.truncated && moonshotScope.selected}
    <p class="panel-note" role="status">{t(locale, 'forecast.moonshotConnectionMissing')}</p>
  {/if}
  {#if !moonshotScope.invalid && moonshotCoverage.state !== 'no_connection' && moonshotCoverage.connection &&
    (!moonshotScope.selected || moonshotScope.selected === moonshotCoverage.connection.id)}
    <MonthForecastAccuracy {locale} provider="moonshot" backtests={moonshotCoverage.lastMonthBacktests} />
  {/if}
  {#if githubCoverage.state !== 'no_connection' || githubScope.selected || githubScope.invalid}
    <div id="github-forecast-scope">
      {@render scopePicker('githubForecastConnection', 'forecast.githubConnection', githubScope)}
      {#if githubScope.invalid}
        <p class="panel-note" role="status" data-github-forecast-invalid-selection>{t(locale, 'forecast.githubInvalidSelection')}</p>
      {:else if !report.truncated && githubCoverage.state !== 'ready'}
        <p class="panel-note" role="status" data-github-unavailable-currencies={githubCoverage.unavailableCurrencies.join(',') || undefined}>
          {t(locale, githubStates[githubCoverage.state])}
          {#if githubCoverage.connection}
            <a href={'/connections/' + encodeURIComponent(githubCoverage.connection.id)}>{githubCoverage.connection.label}</a>
          {/if}
        </p>
      {/if}
      {#if !report.truncated && githubCoverage.connection}
        <p class="panel-note">{t(locale, 'forecast.githubPolicy')}</p>
        {#if githubCoverage.expectedThrough}
          {@const expectedDay = lastIncludedDay(githubCoverage.expectedThrough)}
          <p class="panel-note">{t(locale, 'forecast.githubExpectedDay')} ·
            <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
          </p>
        {/if}
      {/if}
      {#if !githubScope.invalid}
        <MonthForecastAccuracy {locale} provider="github" backtests={githubCoverage.lastMonthBacktests} />
      {/if}
    </div>
  {/if}
  {#if openrouterCoverage.state !== 'no_connection' || openrouterScope.selected || openrouterScope.invalid}
    <div id="openrouter-forecast-scope">
      {@render scopePicker('openrouterForecastConnection', 'forecast.openrouterConnection', openrouterScope)}
      {#if openrouterScope.invalid}
        <p class="panel-note" role="status" data-openrouter-forecast-invalid-selection>
          {t(locale, 'forecast.openrouterInvalidSelection')}
        </p>
      {:else if !report.truncated && openrouterCoverage.state !== 'ready' &&
        (openrouterCoverage.state !== 'unavailable' ||
          (!openrouterCoverage.missingDates.length && !openrouterCoverage.adjustmentDates.length))}
        <p class="panel-note" role="status">{t(locale, openrouterStates[openrouterCoverage.state])}</p>
      {/if}
      {#if !report.truncated && openrouterCoverage.connection}
        <p class="panel-note">{t(locale, 'forecast.openrouterPolicy')}</p>
        {#if openrouterCoverage.expectedThrough}
          {@const expectedDay = lastIncludedDay(openrouterCoverage.expectedThrough)}
          <p class="panel-note">{t(locale, 'forecast.openrouterExpectedDay')} ·
            <time datetime={expectedDay}>{formatCalendarDate(locale, expectedDay)}</time>
          </p>
        {/if}
        {#if openrouterCoverage.missingDates.length}
          <p class="panel-note" role="status" data-openrouter-forecast-missing-dates={openrouterCoverage.missingDates.join(',')}>
            {t(locale, 'forecast.openrouterMissingDays')} · {formattedDates(openrouterCoverage.missingDates)}
          </p>
        {/if}
        {#if openrouterCoverage.adjustmentDates.length}
          <p class="panel-note" role="status" data-openrouter-forecast-adjustment-dates={openrouterCoverage.adjustmentDates.join(',')}>
            {t(locale, 'forecast.openrouterAdjustmentDays')} · {formattedDates(openrouterCoverage.adjustmentDates)}
          </p>
        {/if}
        {#if openrouterScope.historyHref}
          <p class="panel-note">
            <a href={openrouterScope.historyHref}>{t(locale, 'history.title')} · {openrouterCoverage.connection.label}</a>
          </p>
        {/if}
      {/if}
      {#if !openrouterScope.invalid && openrouterCoverage.state !== 'no_connection' && openrouterCoverage.connection &&
        (!openrouterScope.selected || openrouterScope.selected === openrouterCoverage.connection.id)}
        <MonthForecastAccuracy {locale} provider="openrouter" backtests={openrouterCoverage.lastMonthBacktests} />
      {/if}
    </div>
  {/if}
  {#if !report.truncated && (vercelCoverage.state !== 'no_connection' || vercelScope.selected || vercelScope.invalid)}
    <div id="vercel-forecast-scope">
      {@render scopePicker('vercelForecastConnection', 'forecast.vercelConnection', vercelScope)}
      <VercelForecastCoverage {locale} coverage={vercelCoverage} selected={vercelScope.selected} invalid={vercelScope.invalid}
        hasRow={report.rows.some(row => row.providerId === 'vercel')} />
    </div>
  {/if}
  {#if aimlapiCoverage.state !== 'no_connection' || aimlapiScope.selected || aimlapiScope.invalid}
    <div id="aimlapi-forecast-scope">
      {@render scopePicker('aimlapiForecastConnection', 'forecast.aimlapiConnection', aimlapiScope)}
      {#if !report.truncated || aimlapiScope.invalid}
        <AimlapiForecastCoverage {locale} coverage={aimlapiCoverage} selected={aimlapiScope.selected}
          invalid={aimlapiScope.invalid} historyHref={aimlapiScope.historyHref}
          hasRow={report.rows.some(row => row.providerId === 'aimlapi' && row.forecast)} />
      {/if}
    </div>
  {/if}
  {#if report.truncated}
    <p class="panel-empty">{t(locale, 'forecast.tooMany')}</p>
  {:else if !report.rows.length}
    {#if (ociCoverage.state === 'ready' || (ociCoverage.state === 'no_connection' && !selected)) &&
      (openaiCoverage.state === 'ready' || (openaiCoverage.state === 'no_connection' && !openaiScope.selected && !openaiScope.invalid)) &&
      (anthropicCoverage.state === 'ready' ||
        (anthropicCoverage.state === 'no_connection' && !anthropicScope.selected && !anthropicScope.invalid)) &&
      (cloudflareCoverage.state === 'ready' ||
        (cloudflareCoverage.state === 'no_connection' && !cloudflareScope.selected && !cloudflareScope.invalid)) &&
      (moonshotCoverage.state === 'ready' ||
        (moonshotCoverage.state === 'no_connection' && !moonshotScope.selected && !moonshotScope.invalid)) &&
      (githubCoverage.state === 'ready' ||
        (githubCoverage.state === 'no_connection' && !githubScope.selected && !githubScope.invalid)) &&
      (openrouterCoverage.state === 'ready' ||
        (openrouterCoverage.state === 'no_connection' && !openrouterScope.selected && !openrouterScope.invalid)) &&
      (aimlapiCoverage.state === 'ready' ||
        (aimlapiCoverage.state === 'no_connection' && !aimlapiScope.selected && !aimlapiScope.invalid)) &&
      (vercelCoverage.state === 'ready' ||
        (vercelCoverage.state === 'no_connection' && !vercelScope.selected && !vercelScope.invalid))}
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
            <th scope="col">{t(locale, hasLocalPeriod ? 'forecast.observedThroughLocal' : 'forecast.observedThrough')}</th>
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
              data-forecast-currency={row.currency} data-forecast-method={row.method} data-forecast-amount={row.forecast?.amount}
              data-forecast-reason={row.reason}
              data-forecast-period-start={row.reportingPeriod?.periodStart} data-forecast-period-end={row.reportingPeriod?.periodEnd}
              data-forecast-period-time-zone={row.reportingPeriod?.timeZone}>
              <td><a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a></td>
              <td>
                {providerText(locale, row.providerId, row.metricId)}
                <span class="table-secondary">{row.currency} ·
                  {t(locale, row.providerId === 'github' ? 'forecast.githubNetUsageEstimate'
                    : row.providerId === 'openrouter' ? 'forecast.openrouterCreditUsageEstimate'
                    : row.providerId === 'aimlapi' ? 'forecast.aimlapiModelCostEstimate' : methodKeys[row.method])}
                </span>
                <span class="table-secondary">
                  <a href={row.sourceRef} aria-label={t(locale, 'common.docs') + ' · ' + providerText(locale, row.providerId, 'name')}>
                    {t(locale, 'common.docs')}
                  </a>
                </span>
              </td>
              <td><time datetime={lastDay}>{formatCalendarDate(locale, lastDay)}</time>
                {#if hasLocalPeriod} · {row.reportingPeriod?.timeZone ?? calendarTimeZone}{/if}
                {#if row.reportingPeriod}
                  <span class="table-secondary">{@render reportingPeriod(row.reportingPeriod)}</span>
                {/if}
                <span class="table-secondary">{t(locale,'common.updated')} ·
                  <time datetime={row.lastObservedAt}>{formatDateTime(locale, row.reportingPeriod?.timeZone ?? calendarTimeZone, row.lastObservedAt)}</time>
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
                      {#if row.fixedCosts.recordedInvoiceBilled}
                        <span class="table-secondary" data-cloudflare-recorded-invoice-billed={row.fixedCosts.recordedInvoiceBilled.amount}>
                          {t(locale,'cloudflareFixedInvoice.included',{amount:money(row.fixedCosts.recordedInvoiceBilled)})}
                        </span>
                      {/if}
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
  .native-cycle-report {
    margin: 0.75rem 1rem;
  }

  #github-forecast-scope, #openrouter-forecast-scope, #vercel-forecast-scope { scroll-margin-block-start: 72px; }
  .scope-picker { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem 1rem; padding: .8rem 1rem; }
  .scope-picker label { max-inline-size: 100%; }
</style>
