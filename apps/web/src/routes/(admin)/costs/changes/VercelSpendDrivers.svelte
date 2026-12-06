<script lang="ts">
  import { formatAlertValue } from '$lib/alert-values';
  import { exactNumberFormatter, formatNumber, t, type Locale } from '$lib/i18n';
  import type { VercelSpendDrivers } from '$lib/server/vercel-spend-drivers';

  let { locale, drivers }: { locale: Locale; drivers: VercelSpendDrivers } = $props();
  const quantity = $derived(exactNumberFormatter(locale));

  const effects = [
    ['volumeEffect', 'costChanges.vercelDriversVolume'],
    ['unitCostEffect', 'costChanges.vercelDriversUnitCost'],
    ['commitmentEffect', 'costChanges.vercelDriversCommitment'],
    ['residual', 'costChanges.vercelDriversResidual']
  ] as const;
  type Effects = Pick<Extract<VercelSpendDrivers, { state: 'ready' }>, typeof effects[number][0]>;

  function money(value: string) {
    return formatAlertValue(locale, value, 'USD', 'money');
  }
</script>

{#snippet driverEffects(values: Effects, delta?: string)}
  <dl class="driver-effects">
    {#each effects as [field, key] (field)}
      <div>
        <dt>{t(locale, key)}</dt>
        <dd class="numeric-value" data-vercel-spend-driver-effect={field} data-value={values[field]}>{money(values[field])}</dd>
      </div>
    {/each}
    {#if delta !== undefined}
      <div>
        <dt>{t(locale, 'costChanges.vercelDriversBilledChange')}</dt>
        <dd class="numeric-value" data-vercel-spend-driver-effect="delta" data-value={delta}>{money(delta)}</dd>
      </div>
    {/if}
  </dl>
{/snippet}

<section class="spend-drivers" aria-labelledby="vercel-spend-drivers-title" data-vercel-spend-drivers={drivers.state}>
  <h3 id="vercel-spend-drivers-title">{t(locale, 'costChanges.vercelDriversTitle')}</h3>
  {#if drivers.state === 'ready'}
    {@render driverEffects(drivers)}
    <p class="panel-note">{t(locale, 'costChanges.vercelDriversMethod')}</p>
    <p class="coverage">{t(locale, 'costChanges.vercelDriversCoverage', {
      shown: formatNumber(locale, drivers.items.length), comparable: formatNumber(locale, drivers.comparableProducts),
      excluded: formatNumber(locale, drivers.excludedProducts)
    })}</p>
    {#if drivers.items.length}
      <details class="product-drivers">
        <summary>{t(locale, 'costChanges.vercelDriversDetails')}</summary>
        <ul role="list">
          {#each drivers.items as item, index (item.id)}
            {@const headingId = 'vercel-spend-driver-product-' + index}
            <li data-vercel-spend-driver-product={item.id}>
              <h4 id={headingId}>{item.label}</h4>
              {@render driverEffects(item, item.delta)}
              <table aria-labelledby={headingId}>
                <thead>
                  <tr>
                    <th scope="col">{t(locale, 'metric.metric')}</th>
                    <th scope="col">{t(locale, 'costChanges.previous')}</th>
                    <th scope="col">{t(locale, 'costChanges.current')}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">{t(locale, 'costChanges.vercelDriversQuantity', { unit: item.unit })}</th>
                    <td class="numeric-value">{quantity(item.previousQuantity)}</td>
                    <td class="numeric-value">{quantity(item.currentQuantity)}</td>
                  </tr>
                  <tr>
                    <th scope="row">{t(locale, 'costChanges.vercelDriversAverage')}</th>
                    <td class="numeric-value">{money(item.previousAverageEffectiveCost)}</td>
                    <td class="numeric-value">{money(item.currentAverageEffectiveCost)}</td>
                  </tr>
                </tbody>
              </table>
            </li>
          {/each}
        </ul>
      </details>
    {/if}
  {:else}
    <p class="panel-note" role="status">{t(locale, drivers.state === 'unavailable'
      ? 'costChanges.vercelDriversUnavailable' : 'costChanges.vercelDriversTooMany')}</p>
  {/if}
</section>

<style>
  .spend-drivers {
    border-block-start: 1px solid var(--border);
  }

  h3 {
    padding: 1rem;
  }

  .driver-effects {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
    gap: 0.5rem 1rem;
    margin: 0 1.15rem 1rem;
    font-size: 0.875rem;
  }

  .driver-effects > div {
    padding-block-start: 0.4rem;
    border-block-start: 1px solid var(--border);
    overflow-wrap: anywhere;
  }

  .driver-effects dt,
  .coverage {
    color: var(--muted);
  }

  .coverage,
  .product-drivers {
    margin: 0 1.15rem 1rem;
  }

  .coverage {
    font-size: 0.85rem;
  }

  .product-drivers,
  li {
    border-block-start: 1px solid var(--border);
  }

  summary {
    min-block-size: 44px;
    padding: 0.65rem 0.25rem;
    cursor: pointer;
    font-weight: 650;
  }

  ul {
    padding: 0;
    list-style: none;
  }

  li {
    padding-block: 0.75rem;
  }

  h4 {
    margin: 0 0 0.5rem;
    font-size: 0.95rem;
    font-weight: 650;
    overflow-wrap: anywhere;
  }

  li .driver-effects {
    margin-inline: 0;
  }

  table {
    table-layout: fixed;
  }

  :is(th, td) {
    min-inline-size: 0;
    padding: 0.45rem 0.5rem;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  thead th:first-child {
    inline-size: 42%;
  }

  thead th:not(:first-child) {
    text-align: end;
  }
</style>
