<script lang="ts">
  import { formatNumber, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const nativeMoney = (amount: string) => formatNumber(data.locale,amount,{
    style:'currency',currency:'USD',maximumFractionDigits:18
  });
  let rows = $derived([
    {label:'unitCost.perRequest',quantity:'unitCost.requests',value:data.report?.result?.perRequest},
    {label:'unitCost.perThousandTokens',quantity:'unitCost.tokens',value:data.report?.result?.perThousandTokens}
  ] as const);
</script>

<svelte:head><title>{t(data.locale,'unitCost.title')}</title></svelte:head>

<header class="page-heading">
  <div>
    <h1>{t(data.locale,'unitCost.title')}</h1>
    <p>{t(data.locale,'unitCost.description')}</p>
  </div>
  <a class="button button-secondary" href="/costs">{t(data.locale,'costs.title')}</a>
</header>

{#if data.choices.length}
  <section class="panel">
    <form method="GET" class="filter-bar" aria-label={t(data.locale,'unitCost.title')}>
      <label class="field">
        <span>{t(data.locale,'common.connection')}</span>
        <select name="connectionId" required value={data.selected}>
          <option value="">{t(data.locale,'unitCost.selectConnection')}</option>
          {#each data.choices as connection (connection.id)}
            <option value={connection.id}>{connection.label} · {connection.id.slice(0,8)}</option>
          {/each}
        </select>
      </label>
      <label class="field">
        <span>{t(data.locale,'common.from')}</span>
        <input type="date" name="from" value={data.from} max={data.yesterday} required />
      </label>
      <label class="field">
        <span>{t(data.locale,'common.to')}</span>
        <input type="date" name="to" value={data.to} max={data.yesterday} required />
      </label>
      <button class="button button-primary" type="submit">{t(data.locale,'common.apply')}</button>
    </form>
    {#if data.invalidConnection}
      <p role="status">{t(data.locale,'unitCost.selectConnection')}</p>
    {:else if data.invalidDates}
      <p role="status">{t(data.locale,'unitCost.invalidDates')}</p>
    {/if}
  </section>
{:else}
  <p class="panel">{t(data.locale,'unitCost.noConnection')}</p>
{/if}

<style>
  dl {
    display: grid;
    gap: var(--space-4, 1rem);
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
  }
  dd {
    margin-inline-start: 0;
    overflow-wrap: anywhere;
  }
</style>

{#if data.report}
  <section class="panel" aria-labelledby="unit-cost-report">
    <h2 id="unit-cost-report">{t(data.locale,'unitCost.creditSpend')}</h2>
    {#if data.report.result}
      <strong class="headline-value" data-credit-spend={data.report.result.total}>{nativeMoney(data.report.result.total)}</strong>
      <dl>
        {#each rows as row (row.label)}
          <div>
            <dt>{t(data.locale,row.label)}</dt>
            <dd data-unit-cost={row.label} data-unit-value={row.value?.value}>
              {row.value?.value == null ? t(data.locale,'unitCost.unavailable') : nativeMoney(row.value.value)}
              {#if row.value}
                <small> · {t(data.locale,row.quantity,{count:formatNumber(data.locale,row.value.quantity)})}</small>
              {/if}
            </dd>
          </div>
        {/each}
      </dl>
    {:else}
      <p role="status">{t(data.locale,'unitCost.missingDays',{count:formatNumber(data.locale,data.report.missing)})}</p>
    {/if}
  </section>
{/if}
