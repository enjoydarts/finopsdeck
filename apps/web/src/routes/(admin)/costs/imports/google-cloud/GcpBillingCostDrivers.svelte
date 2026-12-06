<script lang="ts">
  import type { Snippet } from 'svelte';
  import { formatNumber, t, type Locale } from '$lib/i18n';
  import type { PageData } from './$types';

  type Comparison = NonNullable<PageData['monthComparison']>;
  type Drivers = NonNullable<Comparison['comparisons'][number]['drivers']>;
  type Amounts = Drivers['services']['residual'];

  interface Props {
    locale: Locale;
    currency: string;
    currentMonth: string;
    previousMonth: string;
    drivers: Drivers | null;
    invoiceMonth: Snippet<[string]>;
  }

  let { locale, currency, currentMonth, previousMonth, drivers, invoiceMonth }: Props = $props();

  const heading = $derived('gcp-billing-cost-drivers-' + currency);
  const dimensions = [
    ['services', 'costChanges.services'],
    ['skus', 'gcpBilling.driverBySku'],
    ['projects', 'gcpFocus.comparisonByProject']
  ] as const;

  const money = $derived.by(() => {
    const language = locale;
    const options = { style: 'currency', currency, currencyDisplay: 'code' } as const;
    const formatters = new Map<number, Intl.NumberFormat>();

    return (value: string) => {
      const maximumFractionDigits = Math.max(3, value.split('.')[1]?.length ?? 0);
      if (maximumFractionDigits > 100) return value + ' ' + options.currency;

      let formatter = formatters.get(maximumFractionDigits);
      if (!formatter) {
        formatter = new Intl.NumberFormat(language, { ...options, maximumFractionDigits });
        formatters.set(maximumFractionDigits, formatter);
      }
      return formatter.format(value as `${number}`);
    };
  });
</script>

{#snippet periodNet(value: string, attributed: boolean)}
  <td class="numeric-value">
    {#if attributed}
      <bdi>{money(value)}</bdi>
    {:else}
      <span aria-hidden="true">—</span>
      <span class="visually-hidden">{t(locale, 'common.unavailable')}</span>
    {/if}
  </td>
{/snippet}

{#snippet amounts(change: Amounts, currentAttributed: boolean, previousAttributed: boolean)}
  {@render periodNet(change.net.current, currentAttributed)}
  {@render periodNet(change.net.previous, previousAttributed)}
  <td class="numeric-value">
    <bdi>{money(change.net.delta)}</bdi>
    <dl class="delta-components">
      <div>
        <dt>{t(locale, 'gcpBilling.gross')}</dt>
        <dd><bdi>{money(change.gross.delta)}</bdi></dd>
      </div>
      <div>
        <dt>{t(locale, 'gcpBilling.credits')}</dt>
        <dd><bdi>{money(change.credits.delta)}</bdi></dd>
      </div>
    </dl>
  </td>
{/snippet}

<section class="driver-currency" aria-labelledby={heading}>
  <h5 id={heading}><bdi>{currency}</bdi></h5>
  {#if drivers}
    {#each dimensions as [dimension, label] (dimension)}
      {@const group = drivers[dimension]}
      {@const dimensionHeading = heading + '-' + dimension}
      <details class="disclosure driver-dimension" open data-gcp-billing-driver-dimension={dimension}>
        <summary id={dimensionHeading}>{t(locale, label)}</summary>
        <p class="driver-note">{t(locale, 'gcpBilling.driverUnknownRows', {
          current: formatNumber(locale, group.unattributedRows.current),
          previous: formatNumber(locale, group.unattributedRows.previous)
        })}</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
        <div class="table-scroll" role="region" aria-labelledby={heading + ' ' + dimensionHeading} tabindex="0">
          <table>
            <thead>
              <tr>
                <th scope="col">{t(locale, 'common.name')}</th>
                <th scope="col" class="numeric-value">
                  {t(locale, 'gcpBilling.net')}
                  <span class="table-secondary">{@render invoiceMonth(currentMonth)}</span>
                </th>
                <th scope="col" class="numeric-value">
                  {t(locale, 'gcpBilling.net')}
                  <span class="table-secondary">{@render invoiceMonth(previousMonth)}</span>
                </th>
                <th scope="col" class="numeric-value">{t(locale, 'gcpBilling.driverNetChange')}</th>
              </tr>
            </thead>
            <tbody>
              {#each group.items as item (JSON.stringify([item.serviceId, item.id]))}
                <tr data-gcp-billing-driver-id={item.serviceId ? JSON.stringify([item.serviceId, item.id]) : item.id}>
                  <th scope="row">
                    <bdi>{item.label || item.id}</bdi>
                    {#if item.label && item.label !== item.id}
                      <span class="table-secondary"><bdi>{item.id}</bdi></span>
                    {/if}
                    {#if item.serviceId}
                      <span class="table-secondary">{t(locale, 'gcpBilling.driverServiceId')} <bdi>{item.serviceId}</bdi></span>
                    {/if}
                  </th>
                  {@render amounts(item, item.currentAttributed, item.previousAttributed)}
                </tr>
              {/each}
              <tr>
                <th scope="row">{t(locale, 'gcpBilling.driverResidual', { count: formatNumber(locale, group.otherCount) })}</th>
                {@render amounts(group.residual, true, true)}
              </tr>
            </tbody>
          </table>
        </div>
      </details>
    {/each}
  {:else}
    <p class="driver-note">{t(locale, 'gcpBilling.driverUnavailable')}</p>
  {/if}
</section>

<style>
  .driver-currency {
    display: grid;
    gap: 0.6rem;
    min-inline-size: 0;
  }

  h5 {
    margin: 0;
    font-size: 0.85rem;
  }

  .driver-dimension {
    min-inline-size: 0;
  }

  summary {
    min-block-size: 44px;
  }

  .driver-note {
    color: var(--muted);
    font-size: 0.8rem;
  }

  .driver-dimension .driver-note {
    padding: 0 0.75rem 0.65rem;
  }

  th[scope='row'] {
    min-inline-size: 7rem;
    overflow-wrap: anywhere;
  }

  th.numeric-value {
    text-align: end;
  }

  .numeric-value bdi {
    white-space: nowrap;
  }

  .delta-components {
    display: grid;
    gap: 0.35rem;
    margin-block-start: 0.35rem;
    color: var(--muted);
    font-size: 0.75rem;
    font-weight: 450;
  }
</style>
