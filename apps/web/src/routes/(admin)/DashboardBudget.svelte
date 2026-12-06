<script lang="ts">
  import { formatDateTime, t, type Locale } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import { metricName, providerName } from '$lib/ui/measurements';
  import type { DashboardBudgetReport } from '$lib/server/dashboard-budget';

  let { locale, timeZone, budgetProgress }: {
    locale: Locale;
    timeZone: string;
    budgetProgress: DashboardBudgetReport | null;
  } = $props();

  const budgetTimeZone = 'UTC';
  const stateMessages = {
    waiting: 'dashboard.budgetWaiting',
    stale: 'dashboard.budgetStale',
    paused: 'dashboard.budgetPaused',
    collection_error: 'dashboard.budgetCollectionError'
  } as const;
  let month = $derived(budgetProgress?.rows.find(row => !row.reportingTimeZone)?.periodStart);
  let monthFormat = $derived(new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: budgetTimeZone }));
  function reportingMonth(start: string, zone: string) {
    return new Intl.DateTimeFormat(locale, {month:'long', year:'numeric', timeZone:zone}).format(new Date(start));
  }
</script>

<section class="panel" id="dashboard-budget-progress" aria-labelledby="dashboard-budget-progress-title"
  data-budget-report={budgetProgress ? 'ready' : 'unavailable'}>
  <header class="panel-heading">
    <div>
      <h2 id="dashboard-budget-progress-title">{t(locale, 'dashboard.budgetProgress')}</h2>
      {#if month}
        <p><time datetime={month.slice(0, 7)}>{monthFormat.format(new Date(month))}</time> · {budgetTimeZone}</p>
      {/if}
    </div>
    <a href="/alerts/rules#budget-rules">{t(locale, 'dashboard.budgetManage')}</a>
  </header>

  {#if !budgetProgress}
    <p class="panel-empty">{t(locale, 'dashboard.budgetUnavailable')}</p>
  {:else if !budgetProgress.rows.length}
    <p class="panel-empty">{t(locale, 'dashboard.budgetEmpty')}</p>
  {:else}
    <ul class="budget-list">
      {#each budgetProgress.rows as row (JSON.stringify([row.connectionId, row.metricId, row.resourceId, row.currency]))}
        {@const over = row.difference?.startsWith('-') ?? false}
        <li data-budget-state={row.state} data-budget-connection={row.connectionId} data-budget-currency={row.currency}
          data-budget-time-zone={row.reportingTimeZone ?? budgetTimeZone}>
          <div>
            <h3>{metricName(locale, row)}</h3>
            <p class="table-secondary">
              {providerName(locale, row.providerId)} ·
              <a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a> ·
              {row.resourceId === 'account' ? t(locale, 'metric.account') : row.resourceId}
            </p>
            {#if row.reportingTimeZone}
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
          {#if row.observedAt}
            <p class="table-secondary">
              {t(locale, 'metric.observed')} · <time datetime={row.observedAt}>{formatDateTime(locale, timeZone, row.observedAt)}</time>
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
