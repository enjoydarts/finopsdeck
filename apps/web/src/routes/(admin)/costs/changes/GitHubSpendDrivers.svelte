<script lang="ts">
  import { formatNumber, t, type Locale } from '$lib/i18n';
  import type { GitHubSpendDriverItem, GitHubSpendDrivers } from '$lib/server/github-spend-drivers';

  let { locale, drivers, delta }: { locale: Locale; drivers: GitHubSpendDrivers; delta: string } = $props();

  const effects = [
    ['volumeEffect', 'costChanges.githubDriversVolume'],
    ['rateEffect', 'costChanges.githubDriversRate'],
    ['discountEffect', 'costChanges.githubDriversDiscount'],
    ['residual', 'costChanges.githubDriversResidual']
  ] as const;
  const usd = { style: 'currency', currency: 'USD' } as const;
  const moneyFormat = $derived(new Intl.NumberFormat(locale, usd));
  const changeFormat = $derived(new Intl.NumberFormat(locale, { ...usd, signDisplay: 'always' }));
  const decimalFormat = $derived(new Intl.NumberFormat(locale, { minimumFractionDigits: 1 }));
  const unavailable = $derived(t(locale, 'common.unavailable'));

  function exactDecimal(format: Intl.NumberFormat, value: string | null, minimumDecimals = 0) {
    if (value === null) return unavailable;
    const [integer, fraction = ''] = value.split('.');
    // Let Intl place the sign, grouping and decimal separator without rounding the source digits.
    const integerValue = integer === '-0' ? -0 : BigInt(integer);
    return format.formatToParts(integerValue).map(part => {
      if (part.type === 'fraction') return fraction.padEnd(minimumDecimals, '0');
      if (part.type === 'decimal' && !fraction && !minimumDecimals) return '';
      return part.value;
    }).join('');
  }

  function exactChange(value: string | null) {
    return exactDecimal(value && /[1-9]/.test(value) ? changeFormat : moneyFormat, value, 2);
  }

  function skuKey(item: GitHubSpendDriverItem) {
    return JSON.stringify([item.product, item.sku, item.unit]);
  }
</script>

{#snippet effectFacts(driver: Pick<GitHubSpendDriverItem, typeof effects[number][0]>, change: string)}
  <dl class="driver-facts">
    {#each effects as [field, key] (field)}
      <div>
        <dt>{t(locale, key)}</dt>
        <dd class="numeric-value">{exactChange(driver[field])}</dd>
      </div>
    {/each}
    <div class="driver-total">
      <dt>{t(locale, 'costChanges.githubDriversNetChange')}</dt>
      <dd class="numeric-value">{exactChange(change)}</dd>
    </div>
  </dl>
{/snippet}

<section class="spend-drivers" aria-labelledby="github-spend-drivers-title" data-github-spend-drivers={drivers.state}>
  <h3 id="github-spend-drivers-title">{t(locale, 'costChanges.githubDriversTitle')}</h3>
  {#if drivers.state === 'ready'}
    {@render effectFacts(drivers, delta)}
    <p class="panel-note">{t(locale, 'costChanges.githubDriversMethod')}</p>
    {#if drivers.items.length}
      <details class="sku-details">
        <summary>{t(locale, 'costChanges.githubDriversDetails')}</summary>
        {#if drivers.more}
          <p class="sku-count">{t(locale, 'costChanges.githubDriversMore', {
            shown: formatNumber(locale, drivers.items.length), total: formatNumber(locale, drivers.skuCount)
          })}</p>
        {/if}
        <ul class="sku-list" role="list">
          {#each drivers.items as item, index (skuKey(item))}
            {@const headingId = 'github-spend-driver-sku-' + index}
            <li>
              <div class="sku-heading">
                <h4 id={headingId}>{item.sku}</h4>
                <span>{item.product} <span aria-hidden="true">·</span> {item.unit}</span>
              </div>
              {@render effectFacts(item, item.delta)}
              <table class="sku-evidence" aria-labelledby={headingId}>
                <thead>
                  <tr>
                    <th scope="col">{t(locale, 'metric.metric')}</th>
                    <th scope="col">{t(locale, 'costChanges.previous')}</th>
                    <th scope="col">{t(locale, 'costChanges.current')}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">{t(locale, 'costChanges.githubDriversNetSpend')}</th>
                    <td class="numeric-value">{exactDecimal(moneyFormat, item.previous, 2)}</td>
                    <td class="numeric-value">{exactDecimal(moneyFormat, item.current, 2)}</td>
                  </tr>
                  <tr>
                    <th scope="row">{t(locale, 'costChanges.githubDriversQuantity')}</th>
                    <td class="numeric-value">{exactDecimal(decimalFormat, item.previousQuantity)}</td>
                    <td class="numeric-value">{exactDecimal(decimalFormat, item.currentQuantity)}</td>
                  </tr>
                  <tr>
                    <th scope="row">{t(locale, 'costChanges.githubDriversUnitPrice')}</th>
                    <td class="numeric-value">{exactDecimal(moneyFormat, item.previousRate, 2)}</td>
                    <td class="numeric-value">{exactDecimal(moneyFormat, item.currentRate, 2)}</td>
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
      ? 'costChanges.githubDriversUnavailable' : 'costChanges.githubDriversTooMany')}</p>
  {/if}
</section>

<style>
  .spend-drivers {
    border-block-start: 1px solid var(--border);
  }

  h3 {
    padding: 1rem;
  }

  .driver-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr));
    gap: 0.5rem 1rem;
    margin: 0 1.15rem 1rem;
    font-size: 0.875rem;
  }

  .driver-facts > div {
    padding-block-start: 0.4rem;
    border-block-start: 1px solid var(--border);
    overflow-wrap: anywhere;
  }

  .driver-facts dt,
  .sku-heading span,
  .sku-count {
    color: var(--muted);
  }

  .driver-total {
    font-weight: 650;
  }

  .sku-details {
    margin: 0 1.15rem 1rem;
    border-block-start: 1px solid var(--border);
  }

  .sku-details summary {
    min-block-size: 44px;
    padding: 0.65rem 0.25rem;
    cursor: pointer;
    font-weight: 650;
  }

  .sku-count,
  .sku-heading span {
    font-size: 0.85rem;
  }

  .sku-list {
    padding: 0;
    list-style: none;
  }

  .sku-list li {
    border-block-start: 1px solid var(--border);
  }

  .sku-heading {
    padding: 0.75rem 0 0.5rem;
    overflow-wrap: anywhere;
  }

  .sku-heading h4 {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 650;
  }

  .sku-list .driver-facts {
    margin-inline: 0;
  }

  .sku-evidence {
    margin-block-end: 0.75rem;
    table-layout: fixed;
  }

  .sku-evidence :is(th, td) {
    padding: 0.45rem 0.5rem;
    min-inline-size: 0;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .sku-evidence thead th:not(:first-child) {
    text-align: end;
  }
</style>
