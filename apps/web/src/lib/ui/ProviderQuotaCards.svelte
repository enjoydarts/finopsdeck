<script lang="ts">
  import { formatDateTime, formatMoney, formatNumber, t, type Locale } from '$lib/i18n';
  import { providerText } from '$lib/providers';
  import type { QuotaWindowView } from '$lib/server/quota-windows';
  import { measurementQuality, metricUnit } from './measurements';

  let { locale, timeZone, providerId, windows }: {
    locale: Locale; timeZone: string; providerId: string; windows: QuotaWindowView[];
  } = $props();

  const quotaKinds = { free_tier: 'providerDashboard.quotaFree', included: 'providerDashboard.quotaIncluded', hard_limit: 'providerDashboard.quotaHard',
    rate_limit: 'providerDashboard.quotaRate', budget: 'providerDashboard.quotaBudget' } as const;
  function value(amount: string | null, currency: string | null) {
    if (amount === null) return t(locale, 'common.unknown');
    return currency ? formatMoney(locale, currency, amount) : formatNumber(locale, amount);
  }
</script>

{#if windows.length}
  <section class="panel" aria-label={t(locale, 'providers.capabilityQuota')}>
    <header class="panel-heading"><h2>{t(locale, 'providers.capabilityQuota')}</h2></header>
    <div class="quotas">
      {#each windows as window (JSON.stringify([window.connectionId, window.scopeId, window.metricKey, window.kind, window.windowType, window.windowCadence, window.scope, window.quality === 'manual', window.windowId, window.unit, window.currency]))}
        <article>
          <h3>{providerText(locale, providerId, window.metricKey)}</h3>
          <p>{t(locale, quotaKinds[window.kind])} · {window.scopeId} · {measurementQuality(locale, window.quality)}</p>
          <p><strong>{value(window.used, window.currency)} / {window.limitKind === 'unlimited' ? t(locale, 'providerDashboard.unlimited') : value(window.limit, window.currency)}</strong> {metricUnit(locale, window)}</p>
          {#if window.utilizationPercent !== null}
            <progress max="100" value={Math.min(100, Math.max(0, Number(window.utilizationPercent)))} aria-label={providerText(locale, providerId, window.metricKey)}></progress>
            <span>{formatNumber(locale, window.utilizationPercent)} {t(locale, 'metric.percent')}</span>
          {/if}
          {#if window.windowCadence && !window.windowStart && !window.windowEnd}
            <p>{t(locale, 'common.period')} · {formatNumber(locale, 1, {style: 'unit', unit: window.windowCadence, unitDisplay: 'long'})}</p>
          {/if}
          {#if window.windowStart || window.windowEnd}
            <p>{t(locale, 'common.period')} ·
              {#if window.windowStart}<time datetime={window.windowStart}>{formatDateTime(locale, timeZone, window.windowStart)}</time>{/if}
              –
              {#if window.windowEnd}<time datetime={window.windowEnd}>{formatDateTime(locale, timeZone, window.windowEnd)}</time>{/if}
            </p>
          {/if}
          {#if window.resetAt}<p>{t(locale, 'metric.resetAt')} · <time datetime={window.resetAt}>{formatDateTime(locale, timeZone, window.resetAt)}</time></p>{/if}
          <p>{t(locale, 'metric.observed')} · <time datetime={window.observedAt}>{formatDateTime(locale, timeZone, window.observedAt)}</time></p>
          {#if window.availability === 'stale'}<span class="tag tag-warning">{t(locale, 'dashboard.stale')}</span>{/if}
        </article>
      {/each}
    </div>
  </section>
{/if}

<style>
  .quotas { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%, 18rem),1fr)); gap: 1rem; padding: 1rem; }
  article { overflow-wrap: anywhere; }
  p, span { font-size: .85rem; }
  progress { max-width: 65%; }
</style>
