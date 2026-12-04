<script lang="ts">
  import { formatNumber, t, type Locale } from '$lib/i18n';
  import type { OpenRouterSpendDrivers } from '$lib/server/openrouter-spend-drivers';

  let { locale, drivers }: { locale: Locale; drivers: OpenRouterSpendDrivers } = $props();

  const bases = ['requests', 'tokens'] as const;
  const stateKeys = {
    unavailable: 'costChanges.openRouterDriversUnavailable',
    adjustment: 'costChanges.openRouterDriversAdjustment',
    too_many: 'costChanges.tooMany'
  } as const;
  const usd = { style: 'currency', currency: 'USD' } as const;

  function exactUsd(value: string) {
    const [integer, fraction = ''] = value.split('.');
    // BigInt preserves long integer values and the decimal string preserves every fractional digit.
    return new Intl.NumberFormat(locale, usd).formatToParts(integer === '-0' ? -0 : BigInt(integer))
      .map(part => part.type === 'fraction' ? fraction.padEnd(2, '0') : part.value).join('');
  }
</script>

<section class="spend-drivers" aria-labelledby="openrouter-spend-drivers-title" data-openrouter-spend-drivers={drivers.state}>
  <h3 id="openrouter-spend-drivers-title">{t(locale, 'costChanges.openRouterDriversTitle')}</h3>
  {#if drivers.state === 'ready'}
    <p class="panel-note">{t(locale, 'costChanges.openRouterDriversMethod')}</p>
    <div class="driver-bases">
      {#each bases as basis (basis)}
        {@const driver = drivers[basis]}
        {@const requests = basis === 'requests'}
        {@const headingId = 'openrouter-spend-drivers-' + basis}
        <section aria-labelledby={headingId} data-openrouter-spend-driver-basis={basis} data-openrouter-spend-driver-state={driver.state}>
          <h4 id={headingId}>{t(locale, requests ? 'costChanges.openRouterDriversByRequest' : 'costChanges.openRouterDriversByToken')}</h4>
          {#if driver.state !== 'missing_quantity'}
            <table class="driver-metrics" aria-labelledby={headingId}>
              <thead>
                <tr>
                  <th scope="col">{t(locale, 'metric.metric')}</th>
                  <th scope="col">{t(locale, 'costChanges.current')}</th>
                  <th scope="col">{t(locale, 'costChanges.previous')}</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">{t(locale, requests ? 'metric.requests' : 'costChanges.openRouterDriversReportedTokens')}</th>
                  <td class="numeric-value">{formatNumber(locale, BigInt(driver.currentQuantity))}</td>
                  <td class="numeric-value">{formatNumber(locale, BigInt(driver.previousQuantity))}</td>
                </tr>
                {#if driver.state === 'ready'}
                  <tr>
                    <th scope="row">
                      {requests ? t(locale, 'costChanges.openRouterDriversRequestAverage')
                        : t(locale, 'costChanges.openRouterDriversTokenAverage', { count: formatNumber(locale, 1000) })}
                    </th>
                    <td class="numeric-value">{exactUsd(driver.currentUnitCost)}</td>
                    <td class="numeric-value">{exactUsd(driver.previousUnitCost)}</td>
                  </tr>
                {/if}
              </tbody>
            </table>
          {/if}
          {#if driver.state === 'ready'}
            <dl class="data-facts driver-effects">
              <div>
                <dt>{t(locale, 'costChanges.openRouterDriversVolumeEffect')}</dt>
                <dd class="numeric-value">{exactUsd(driver.volumeEffect)}</dd>
              </div>
              <div>
                <dt>{t(locale, 'costChanges.openRouterDriversAverageEffect')}</dt>
                <dd class="numeric-value">{exactUsd(driver.unitCostEffect)}</dd>
              </div>
              <div>
                <dt>{t(locale, 'costChanges.openRouterDriversResidual')}</dt>
                <dd class="numeric-value">{exactUsd(driver.residual)}</dd>
              </div>
            </dl>
          {:else}
            <p class="panel-note driver-status" role="status">
              {t(locale, driver.state === 'zero_quantity' ? 'costChanges.openRouterDriversZero' : 'costChanges.openRouterDriversMissing')}
            </p>
          {/if}
        </section>
      {/each}
    </div>
  {:else}
    <p class="panel-note" role="status">{t(locale, stateKeys[drivers.state])}</p>
  {/if}
</section>

<style>
  .spend-drivers {
    border-block-start: 1px solid var(--border);
  }

  h3 {
    padding: 1rem;
  }

  h4 {
    margin: 0 0 0.6rem;
    font-size: 0.875rem;
    font-weight: 650;
  }

  .driver-bases {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 28rem), 1fr));
    gap: 1.25rem;
    padding: 0 1.15rem 1.05rem;
  }

  .driver-metrics {
    table-layout: fixed;
  }

  .driver-metrics :is(th, td) {
    overflow-wrap: anywhere;
    padding: 0.55rem 0.5rem;
  }

  .driver-metrics thead th {
    white-space: normal;
  }

  .driver-metrics thead th:first-child {
    inline-size: 42%;
  }

  .driver-metrics thead th:not(:first-child) {
    text-align: end;
  }

  .driver-effects {
    margin: 0.5rem 0 0;
    border-block-start: 1px solid var(--border);
  }

  .driver-effects :is(dt, dd) {
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }

  .driver-status {
    margin: 0.6rem 0 0;
  }
</style>
