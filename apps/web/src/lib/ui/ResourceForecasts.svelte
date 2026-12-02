<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, t, type Locale } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import type { loadAllowanceForecasts } from '$lib/server/allowance-forecasts';
  import type { loadBalanceForecasts } from '$lib/server/balance-forecasts';
  import { metricUnit } from './measurements';

  type Props = { locale: Locale; timeZone: string } & (
    { kind: 'allowance'; report: Awaited<ReturnType<typeof loadAllowanceForecasts>> } |
    { kind: 'balance'; report: Awaited<ReturnType<typeof loadBalanceForecasts>> }
  );
  let { locale, timeZone, kind, report }: Props = $props();
  const reasons = {
    at_limit: 'forecast.atLimit', below_limit: 'forecast.belowLimit', no_usage: 'forecast.noRecentUsage',
    stale: 'dashboard.stale', insufficient_history: 'forecast.incomplete',
    connection_unavailable: 'metric.unavailable', missing_balance: 'metric.unavailable',
    stale_balance: 'dashboard.stale', freeze_unknown: 'metric.unavailable', frozen: 'forecast.balanceFrozen',
    nonpositive_balance: 'forecast.balanceDepleted', incomplete_history: 'forecast.incomplete',
    no_drain: 'forecast.noRecentUsage', beyond_horizon: 'forecast.beyondHorizon'
  } as const;
  let titleId = $derived(kind + '-forecast-title');
  const quantity = (value: string) => formatNumber(locale,value) + ' ' + metricUnit(locale,{unit:'rows',currency:null});
  const formatInstant = (value: string | null) =>
    value === null ? t(locale,'forecast.noProjectedDate') : formatDateTime(locale,timeZone,value);
</script>

{#if report.rows.length || report.truncated}
  <section class="panel" aria-labelledby={titleId}>
    <header class="panel-heading">
      <h2 id={titleId}>{t(locale,kind === 'allowance' ? 'forecast.allowanceTitle' : 'forecast.balanceTitle')}</h2>
    </header>
    <p class="panel-note">{t(locale,kind === 'allowance' ? 'forecast.allowanceDescription' : 'forecast.balanceDescription')}</p>
    {#if report.truncated}
      <p class="panel-empty">{t(locale,'forecast.tooManyResourceSeries')}</p>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby={titleId} tabindex="0">
        <table>
          <thead><tr>
            <th scope="col">{t(locale,'metric.metric')}</th>
            <th scope="col">{t(locale,'metric.days')}</th>
            <th scope="col">{t(locale,kind === 'allowance' ? 'forecast.usagePerDay' : 'forecast.debitPerDay')}</th>
            <th scope="col">{t(locale,kind === 'allowance' ? 'forecast.limitAt' : 'forecast.exhaustionAt')}</th>
            <th scope="col">{t(locale,'forecast.scenarioRange')}</th>
            <th scope="col">{t(locale,'forecast.backtestError')}</th>
          </tr></thead>
          <tbody>
            {#each report.rows as row (JSON.stringify([row.connectionId,row.metricId,'scopeId' in row ? row.scopeId : row.resourceId]))}
              {@const eventAt = 'projectedLimitAt' in row ? row.projectedLimitAt : row.exhaustionAt}
              <tr>
                <th scope="row">
                  <span class="table-title">{providerText(locale,row.providerId,row.metricId)}</span>
                  <span class="table-secondary"><a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a></span>
                  {#if 'limit' in row}
                    <span class="table-secondary">{formatNumber(locale,row.used)} / {quantity(row.limit)}</span>
                    <span class="table-secondary">{t(locale,'metric.resetAt')} · {formatDateTime(locale,timeZone,row.resetAt)}</span>
                  {:else if row.balance}
                    <span class="table-secondary">{formatMoney(locale,row.balance.currency,row.balance.amount)}</span>
                  {/if}
                  {#if row.observedAt}
                    <span class="table-secondary">{t(locale,'metric.observed')} · {formatDateTime(locale,timeZone,row.observedAt)}</span>
                  {/if}
                  <span class="table-secondary"><a href={row.sourceRef}>{t(locale,'common.docs')}</a></span>
                </th>
                <td>{formatNumber(locale,row.observedDays)}</td>
                <td>
                  {#if 'dailyUsage' in row}
                    {row.dailyUsage === null ? t(locale,'common.emptyValue') : quantity(row.dailyUsage)}
                  {:else}
                    {row.averageDailyDebit ? formatMoney(locale,row.averageDailyDebit.currency,row.averageDailyDebit.amount) : t(locale,'common.emptyValue')}
                  {/if}
                </td>
                <td>{eventAt ? formatInstant(eventAt) : t(locale,row.reason === 'projected' ? 'metric.unavailable' : reasons[row.reason])}</td>
                <td>
                  {#if row.scenarioRange?.earliestAt || row.scenarioRange?.latestAt}
                    {t(locale,'forecast.rangeAmounts',{low:formatInstant(row.scenarioRange.earliestAt),high:formatInstant(row.scenarioRange.latestAt)})}
                  {:else}
                    {t(locale,'common.emptyValue')}
                  {/if}
                </td>
                <td>
                  {#if row.backtest && 'meanAbsoluteError' in row.backtest}
                    {quantity(row.backtest.meanAbsoluteError)}
                    <span class="table-secondary">{t(locale,'forecast.backtestDays',{count:formatNumber(locale,row.backtest.scoredDays)})}</span>
                  {:else if row.backtest}
                    {formatMoney(locale,row.backtest.absoluteError.currency,row.backtest.absoluteError.amount)}
                    <span class="table-secondary">{t(locale,'forecast.backtestDays',{count:formatNumber(locale,1)})}</span>
                  {:else}
                    {t(locale,'common.emptyValue')}
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>
{/if}
