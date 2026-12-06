<script lang="ts">
  import { formatCalendarDate, formatDateTime, t, type Locale } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import { metricName, providerName } from '$lib/ui/measurements';
  import type { DashboardBudgetReport } from '$lib/server/dashboard-budget';
  import type { DashboardBudgetScope } from '$lib/server/overview-scoped-budget';

  let { locale, timeZone, budgetProgress, scope }: {
    locale: Locale;
    timeZone: string;
    budgetProgress: DashboardBudgetReport | null;
    scope?: DashboardBudgetScope;
  } = $props();

  const budgetTimeZone = 'UTC';
  const stateMessages = {
    waiting: 'dashboard.budgetWaiting',
    stale: 'dashboard.budgetStale',
    paused: 'dashboard.budgetPaused',
    collection_error: 'dashboard.budgetCollectionError'
  } as const;
  const scopeMessages = {
    choose_connection: 'dashboard.budgetChooseConnection',
    no_connection: 'overviewSpend.noConnection',
    unsupported_scope: 'dashboard.budgetUnsupportedScope',
    unsupported_period: 'dashboard.budgetUnsupportedPeriod',
    missing_currency: 'dashboard.budgetMissingCurrency',
    no_rules: 'dashboard.budgetNoRules',
    waiting: 'dashboard.budgetScopedWaiting',
    unavailable: 'dashboard.budgetUnavailable'
  } as const;

  let period = $derived(scope?.reportingPeriod);
  let month = $derived(budgetProgress?.rows.find(row => !row.reportingTimeZone)?.periodStart);
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: budgetTimeZone }));
  function reportingMonth(start: string, zone: string) {
    return new Intl.DateTimeFormat(locale, {month:'long', year:'numeric', timeZone:zone}).format(new Date(start));
  }

  function lastActualDay(exclusiveEnd: string, zone: string) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(Date.parse(exclusiveEnd) - 1);
    return ['year', 'month', 'day'].map(part => parts.find(entry => entry.type === part)?.value).join('-');
  }
</script>

<section class="panel" id="dashboard-budget-progress" aria-labelledby="dashboard-budget-progress-title"
  data-budget-report={budgetProgress ? 'ready' : 'unavailable'} data-overview-budget-state={scope?.state}
  data-overview-budget-provider={scope?.providerId} data-overview-budget-connection={scope?.connection?.id}
  data-overview-budget-time-zone={period?.timeZone} data-overview-budget-period-start={period?.periodStart}>
  <header class="panel-heading">
    <div>
      <h2 id="dashboard-budget-progress-title">{t(locale, 'dashboard.budgetProgress')}</h2>
      {#if scope?.providerId || scope?.connection}
        <p>
          {#if scope.providerId}{providerName(locale, scope.providerId)}{/if}
          {#if scope.providerId && scope.connection} · {/if}
          {#if scope.connection}
            <a href={'/connections/' + encodeURIComponent(scope.connection.id)}>{scope.connection.label}</a>
          {/if}
        </p>
      {/if}
      {#if period}
        <p><time datetime={period.periodStart}>{reportingMonth(period.periodStart, period.timeZone)}</time> · {period.timeZone}</p>
      {:else if month}
        <p><time datetime={month.slice(0, 7)}>{monthFormat.format(new Date(month))}</time> · {budgetTimeZone}</p>
      {/if}
    </div>
    <a href="/alerts/rules#budget-rules">{t(locale, 'dashboard.budgetManage')}</a>
  </header>

  {#if scope && scope.state !== 'ready' && !budgetProgress?.rows.length}
    <p class="panel-empty" role="status">{t(locale, scopeMessages[scope.state])}</p>
  {:else if !budgetProgress}
    <p class="panel-empty">{t(locale, 'dashboard.budgetUnavailable')}</p>
  {:else if !budgetProgress.rows.length}
    <p class="panel-empty">{t(locale, 'dashboard.budgetEmpty')}</p>
  {:else}
    <ul class="budget-list">
      {#each budgetProgress.rows as row (JSON.stringify([row.connectionId, row.metricId, row.resourceId, row.currency]))}
        {@const over = row.difference?.startsWith('-') ?? false}
        {@const zone = row.reportingTimeZone ?? budgetTimeZone}
        {@const actualDay = scope && row.state === 'ready' && row.actualThrough ? lastActualDay(row.actualThrough, zone) : null}
        <li data-budget-state={row.state} data-budget-connection={row.connectionId} data-budget-currency={row.currency}
          data-budget-time-zone={zone} data-budget-actual-through={actualDay}>
          <div>
            <h3>{metricName(locale, row)}</h3>
            <p class="table-secondary">
              {providerName(locale, row.providerId)} ·
              <a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a> ·
              {row.resourceId === 'account' ? t(locale, 'metric.account') : row.resourceId}
            </p>
            {#if row.reportingTimeZone && (row.reportingTimeZone !== period?.timeZone || row.periodStart !== period?.periodStart)}
              <p class="table-secondary">
                <time datetime={row.periodStart}>{reportingMonth(row.periodStart,row.reportingTimeZone)}</time> ·
                {row.reportingTimeZone}
              </p>
            {/if}
          </div>
          <dl class="budget-values">
            <div>
              <dt>{t(locale, 'alertRules.budgetAmount')}</dt>
              <dd data-budget-threshold={row.threshold}>{formatAlertValue(locale, row.threshold, row.currency, 'money')}</dd>
            </div>
            <div>
              <dt>{t(locale, 'dashboard.actual')}</dt>
              <dd data-budget-amount={row.amount ?? undefined}>
                {row.amount === null ? t(locale, 'common.unavailable') : formatAlertValue(locale, row.amount, row.currency, 'money')}
              </dd>
            </div>
            {#if row.difference !== null}
              <div class={{ over }}>
                <dt>{t(locale, over ? 'dashboard.budgetOver' : row.difference === '0' ? 'dashboard.budgetAt' : 'usage.remaining')}</dt>
                <dd data-budget-difference={row.difference}>
                  {formatAlertValue(locale, over ? row.difference.slice(1) : row.difference, row.currency, 'money')}
                </dd>
              </div>
            {/if}
          </dl>
          {#if row.state !== 'ready'}
            <p class="budget-note">
              {t(locale, row.state === 'waiting' && row.reportingTimeZone === 'Asia/Shanghai' ? 'dashboard.budgetMoonshotWaiting'
                : row.state === 'waiting' && row.reportingTimeZone === 'America/Los_Angeles' ? 'dashboard.budgetVercelWaiting' : stateMessages[row.state])}
            </p>
          {/if}
          {#if actualDay}
            <p class="table-secondary">
              {t(locale, 'forecast.observedThroughLocal')} · <time datetime={actualDay}>{formatCalendarDate(locale, actualDay)}</time>
            </p>
          {:else if row.observedAt}
            <p class="table-secondary">
              {t(locale, scope ? 'common.updated' : 'metric.observed')} ·
              <time datetime={row.observedAt}>{formatDateTime(locale, timeZone, row.observedAt)}</time>
            </p>
          {/if}
        </li>
      {/each}
    </ul>
    {#if budgetProgress.more}
      <p class="panel-note">{t(locale, 'dashboard.budgetMore')}</p>
    {/if}
  {/if}
</section>

<style>
  .budget-list { margin: 0; padding: 0; list-style: none; }
  .budget-list > li {
    display: grid;
    gap: .45rem;
    padding: .8rem 1rem;
    border-block-end: 1px solid var(--border);
    overflow-wrap: anywhere;
  }
  .budget-list > li:last-child { border-block-end: 0; }
  .budget-values {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr));
    gap: .42rem .9rem;
  }
  .budget-values dt, .budget-note { color: var(--muted); font-size: .85rem; }
  .budget-values dd { font-weight: 650; font-variant-numeric: tabular-nums; }
  .over dt, .over dd { color: var(--danger); }
</style>
