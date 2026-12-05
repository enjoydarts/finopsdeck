<script lang="ts">
  import { formatDateTime, formatNumber, formatQuantity, t, type Locale } from '$lib/i18n';
  import { formatAlertValue } from '$lib/alert-values';
  import { providerText } from '$lib/providers';
  import type { AllowanceForecastRow, loadAllowanceForecasts } from '$lib/server/allowance-forecasts';
  import type { loadBalanceForecasts } from '$lib/server/balance-forecasts';
  import { metricUnit, providerName } from './measurements';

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
    inconsistent_credits: 'forecast.inconsistentCredits',
    no_drain: 'forecast.noRecentUsage', beyond_horizon: 'forecast.beyondHorizon'
  } as const;
  const balanceDescriptions = [
    ['aimlapi', 'forecast.aimlapiBalanceDescription'],
    ['matmul_cloud', 'forecast.balanceDescription'],
    ['moonshot', 'forecast.moonshotBalanceDescription'],
    ['openrouter', 'forecast.openrouterBalanceDescription']
  ] as const;
  let titleId = $derived(kind + '-forecast-title');
  let descriptions = $derived(kind === 'balance'
    ? balanceDescriptions.filter(([providerId]) => report.rows.some(row => row.providerId === providerId))
    : []);
  const nativeValue = (value: string) => {
    const fractionDigits = value.split('.')[1]?.length ?? 0;
    return fractionDigits > 100 ? value : formatNumber(locale, value, { maximumFractionDigits: fractionDigits });
  };
  const quantity = (value: string, unit: AllowanceForecastRow['unit']) => unit === 'bytes'
    ? formatQuantity(locale, value, unit) : nativeValue(value) + ' ' + metricUnit(locale, { unit, currency: null });
  const money = ({ amount, currency }: { amount: string; currency: string }) => formatAlertValue(locale, amount, currency, 'money');
  const formatInstant = (value: string | null) =>
    value === null ? t(locale,'forecast.noProjectedDate') : formatDateTime(locale,timeZone,value);
</script>

{#snippet instant(value: string)}
  <time datetime={value}>{formatDateTime(locale,timeZone,value)}</time>
{/snippet}

{#if report.rows.length || report.truncated}
  <section class="panel" aria-labelledby={titleId}>
    <header class="panel-heading">
      <h2 id={titleId}>{t(locale,kind === 'allowance' ? 'forecast.allowanceTitle' : 'forecast.balanceTitle')}</h2>
    </header>
    {#if kind === 'allowance'}
      <p class="panel-note">{t(locale,'forecast.allowanceDescription')}</p>
    {:else}
      {#each descriptions as [providerId, message] (providerId)}
        <p class="panel-note">
          {#if descriptions.length > 1 || providerId === 'aimlapi'}{providerName(locale, providerId)} · {/if}{t(locale, message)}
        </p>
      {/each}
    {/if}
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
            {#each report.rows as row (JSON.stringify([row.connectionId, row.providerId, row.metricId, 'scopeId' in row ? row.scopeId : row.resourceId]))}
              {@const eventAt = 'projectedLimitAt' in row ? row.projectedLimitAt : row.exhaustionAt}
              <tr>
                <th scope="row">
                  <span class="table-title">{providerText(locale,row.providerId,row.metricId)}</span>
                  <span class="table-secondary">
                    <a href={'/connections/' + encodeURIComponent(row.connectionId)}>{row.connectionLabel}</a>
                    {#if 'scopeId' in row && row.scopeId !== 'account'} · {row.scopeLabel ?? row.scopeId}{/if}
                  </span>
                  {#if 'limit' in row}
                    <span class="table-secondary">
                      {row.unit === 'bytes' ? quantity(row.used, row.unit) : nativeValue(row.used)} / {quantity(row.limit, row.unit)}
                    </span>
                    {#if row.providerId === 'cloudflare'}
                      <span class="table-secondary">{t(locale,'metric.periodStart')} · {@render instant(row.windowStart)}</span>
                    {/if}
                    <span class="table-secondary">{t(locale,'metric.resetAt')} · {@render instant(row.resetAt)}</span>
                    {#if row.providerId === 'cloudflare' && row.usageThrough}
                      <span class="table-secondary">{t(locale,'forecast.usageThrough')} · {@render instant(row.usageThrough)}</span>
                    {/if}
                  {:else if row.balance}
                    <span class="table-secondary">{money(row.balance)}</span>
                  {/if}
                  {#if 'autoTopUpEnabled' in row && typeof row.autoTopUpEnabled === 'boolean'}
                    <span class="table-secondary">
                      {t(locale, row.autoTopUpEnabled ? 'forecast.aimlapiAutoTopUpEnabled' : 'forecast.aimlapiAutoTopUpDisabled')}
                    </span>
                  {/if}
                  {#if row.observedAt}
                    <span class="table-secondary">{t(locale,'metric.observed')} · {@render instant(row.observedAt)}</span>
                  {/if}
                  <span class="table-secondary"><a href={row.sourceRef}>{t(locale,'common.docs')}</a></span>
                </th>
                <td>
                  {formatNumber(locale,row.observedDays)}
                  {#if 'sampleTimeZone' in row && row.sampleStart}<span class="table-secondary">{row.sampleTimeZone}</span>{/if}
                </td>
                <td>
                  {#if 'dailyUsage' in row}
                    {row.dailyUsage === null ? t(locale,'common.emptyValue') : quantity(row.dailyUsage, row.unit)}
                  {:else}
                    {row.averageDailyDebit ? money(row.averageDailyDebit) : t(locale,'common.emptyValue')}
                  {/if}
                </td>
                <td>
                  {#if eventAt}
                    {@render instant(eventAt)}
                  {:else}
                    {t(locale,row.reason === 'projected' ? 'metric.unavailable' : reasons[row.reason])}
                  {/if}
                  {#if 'projectedOverageCost' in row && row.projectedOverageCost}
                    <span class="table-secondary">
                      <a href={row.projectedOverageCost.priceSource}>{t(locale,'forecast.cycleOverage')}</a> · {money(row.projectedOverageCost)}
                    </span>
                  {/if}
                </td>
                <td>
                  {#if row.scenarioRange?.earliestAt || row.scenarioRange?.latestAt}
                    {t(locale,'forecast.rangeAmounts',{low:formatInstant(row.scenarioRange.earliestAt),high:formatInstant(row.scenarioRange.latestAt)})}
                  {:else}
                    {t(locale,'common.emptyValue')}
                  {/if}
                </td>
                <td>
                  {#if 'dailyUsage' in row && row.backtest}
                    {quantity(row.backtest.meanAbsoluteError, row.unit)}
                    <span class="table-secondary">{t(locale,'forecast.backtestDays',{count:formatNumber(locale,row.backtest.scoredDays)})}</span>
                  {:else if 'averageDailyDebit' in row && row.backtest}
                    {money(row.backtest.absoluteError)}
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
