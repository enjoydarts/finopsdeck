<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, formatQuantity, t, type Locale } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import type { QuotaWindowView } from '$lib/server/quota-windows';
  import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
  import { measurementQuality, metricUnit } from './measurements';

  let { locale, timeZone, providerId, windows, showEmpty = false }: {
    locale: Locale; timeZone: string; providerId?: string; windows: QuotaWindowView[]; showEmpty?: boolean;
  } = $props();

  const quotaKinds = { free_tier: 'providerDashboard.quotaFree', included: 'providerDashboard.quotaIncluded', hard_limit: 'providerDashboard.quotaHard',
    rate_limit: 'providerDashboard.quotaRate', budget: 'providerDashboard.quotaBudget' } as const;
  const riskOrder = (a: QuotaWindowView, b: QuotaWindowView) => {
    if (a.utilizationPercent === null) return b.utilizationPercent === null ? 0 : 1;
    if (b.utilizationPercent === null) return -1;
    const difference = subtractDecimal(b.utilizationPercent, a.utilizationPercent);
    return difference === '0' ? 0 : difference.startsWith('-') ? -1 : 1;
  };
  let sorted = $derived(windows.toSorted(riskOrder));
  function value(amount: string | null, window: QuotaWindowView) {
    if (amount === null) return t(locale, 'common.unknown');
    if (window.currency) return formatMoney(locale, window.currency, amount);
    if (window.unit === 'bytes' || window.unit === 'ms') return formatQuantity(locale, amount, window.unit);
    return formatNumber(locale, amount) + ' ' + metricUnit(locale, window);
  }
</script>

{#if windows.length || showEmpty}
  <section class="panel" id="quotas">
    <header class="panel-heading"><h2>{t(locale, 'providers.capabilityQuota')}</h2></header>
    {#if !windows.length}
      <p class="panel-note">{t(locale, 'usage.noQuota')}</p>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-label={t(locale, 'providers.capabilityQuota')} tabindex="0">
        <table>
          <thead><tr>
            <th scope="col">{t(locale, 'metric.metric')}</th>
            <th scope="col">{t(locale, 'providers.capabilityUsage')}</th>
            <th scope="col">{t(locale, 'metric.limit')}</th>
            <th scope="col">{t(locale, 'usage.remaining')}</th>
            <th scope="col" aria-sort="descending">{t(locale, 'usage.utilization')}</th>
            <th scope="col">{t(locale, 'metric.resetAt')}</th>
          </tr></thead>
          <tbody>
            {#each sorted as window (JSON.stringify([window.connectionId, window.scopeId, window.metricKey, window.kind, window.windowType, window.windowCadence, window.scope, window.quality === 'manual', window.windowId, window.unit, window.currency]))}
              {@const metric = providerText(locale, providerId ?? window.providerId, window.metricKey)}
              <tr>
                <th scope="row">
                  <span class="table-title">{metric}</span>
                  <span class="table-secondary"><a href={'/connections/' + encodeURIComponent(window.connectionId)}>{window.connectionLabel}</a> · {window.resourceName || window.scopeId}</span>
                  <span class="table-secondary">{t(locale, quotaKinds[window.kind])} · {measurementQuality(locale, window.quality)}</span>
                  {#if window.windowCadence}<span class="table-secondary">{formatNumber(locale, 1, {style: 'unit', unit: window.windowCadence, unitDisplay: 'long'})}</span>{/if}
                  {#if window.windowStart || window.windowEnd}
                    <span class="table-secondary">{t(locale, 'common.period')} · {formatDateTime(locale, timeZone, window.windowStart)} – {formatDateTime(locale, timeZone, window.windowEnd)}</span>
                  {/if}
                  <span class="table-secondary">{t(locale, 'metric.observed')} · {formatDateTime(locale, timeZone, window.observedAt)}</span>
                  {#if window.availability === 'stale'}<span class="tag tag-warning">{t(locale, 'dashboard.stale')}</span>{/if}
                </th>
                <td class="quantity" title={window.used === null ? undefined : window.used + ' ' + window.unit}>{value(window.used, window)}</td>
                <td class="quantity" title={window.limit === null ? undefined : window.limit + ' ' + window.unit}>
                  {window.limitKind === 'unlimited' ? t(locale, 'providerDashboard.unlimited') : value(window.limit, window)}
                </td>
                <td class="quantity" title={window.remaining === null ? undefined : window.remaining + ' ' + window.unit}>
                  {window.limitKind === 'unlimited' ? t(locale, 'providerDashboard.unlimited') : value(window.remaining, window)}
                </td>
                <td>
                  {#if window.utilizationPercent !== null}
                    <span class="quantity" title={window.utilizationPercent + '%'}>{formatNumber(locale, window.utilizationPercent, { maximumSignificantDigits: 4, roundingMode: 'trunc' })}%</span>
                    <progress class:over-limit={Number(window.utilizationPercent) >= 100} max="100" value={Math.min(100, Number(window.utilizationPercent))} aria-label={metric + ' · ' + t(locale, 'usage.utilization')}></progress>
                  {:else}
                    {t(locale, window.limitKind === 'unlimited' ? 'providerDashboard.unlimited' : 'common.unknown')}
                  {/if}
                </td>
                <td>{window.resetAt ? formatDateTime(locale, timeZone, window.resetAt) : t(locale, window.windowType === 'instant' ? 'usage.noReset' : 'common.unknown')}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>
{/if}

<style>
  .quantity { white-space: nowrap; font-variant-numeric: tabular-nums; }
  progress { display: block; width: 6rem; max-width: 100%; height: .55rem; margin-top: .35rem; accent-color: var(--primary); }
  progress.over-limit { accent-color: var(--warning); }
</style>
