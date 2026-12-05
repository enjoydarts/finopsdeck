<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { formatDateTime, formatNumber, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let pending = $state(false);
  type Band = NonNullable<PageProps['data']['current']>['quote']['bands'][number];

  const submit: SubmitFunction = () => {
    pending = true;
    return async ({ update }) => {
      try {
        await update();
      } finally {
        pending = false;
      }
    };
  };

  function price(band: Band) {
    return formatNumber(data.locale, band.price, {
      style: 'currency', currency: band.currency, currencyDisplay: 'code', maximumFractionDigits: 30
    });
  }

  function range(band: Band) {
    const begin = formatNumber(data.locale, band.begin, { maximumFractionDigits: 30 });
    if (band.end === null) return t(data.locale, 'awsS3Price.bandAbove', { begin });
    const end = formatNumber(data.locale, band.end, { maximumFractionDigits: 30 });
    return t(data.locale, 'awsS3Price.bandRange', { begin, end });
  }
</script>

<svelte:head><title>{t(data.locale, 'awsS3Price.title')}</title></svelte:head>

{#snippet time(value: string)}
  <time datetime={value}>{formatDateTime(data.locale, data.settings.timeZone, value)}</time>
{/snippet}

{#snippet bandDescription(band: Band)}
  <h3>{t(data.locale, band.measure === 'storage' ? 'awsS3Price.storage' : 'awsS3Price.tier2Requests')}</h3>
  <p class="muted">{range(band)} · {t(data.locale, band.unit === 'GB-Mo' ? 'awsS3Price.perGbMonth' : 'awsS3Price.perRequest')}</p>
{/snippet}

<header class="page-heading">
  <div>
    <h1>{t(data.locale, 'awsS3Price.title')}</h1>
    <p>{t(data.locale, 'awsS3Price.description')}</p>
  </div>
  <a class="button button-secondary" href="/costs">{t(data.locale, 'costs.title')}</a>
</header>

<div class="panel">
  <p>{t(data.locale, 'awsS3Price.scope')} <a href={data.source}>{t(data.locale, 'catalogPrice.source')}</a></p>
  {#if data.canManage}
    <div class="action-row" aria-busy={pending}>
      <form method="POST" action="?/refresh" use:enhance={submit}>
        <button class="button button-primary" type="submit" disabled={pending}>{t(data.locale, 'catalogPrice.refresh')}</button>
      </form>
      {#if data.current}
        <form method="POST" action="?/monitor" use:enhance={submit} data-aws-s3-monitor={data.monitorDue === null ? 'off' : 'on'}>
          <button class="button button-secondary" type="submit" name="mode" value={data.monitorDue === null ? 'enable' : 'disable'} disabled={pending}>
            {t(data.locale, data.monitorDue === null ? 'catalogPrice.enableMonitor' : 'catalogPrice.disableMonitor')}
          </button>
        </form>
      {/if}
    </div>
    <p class="muted">{t(data.locale, 'awsS3Price.monitorHelp')}</p>
  {/if}
  {#if data.monitorDue !== null}
    <p>{t(data.locale, 'catalogPrice.monitorDue')} {@render time(new Date(data.monitorDue).toISOString())}</p>
  {/if}
  <FormFeedback locale={data.locale} feedback={form} />
  {#if data.error && !form?.error}<p role="status">{t(data.locale, 'awsS3Price.refreshFailed')}</p>{/if}
</div>

{#if data.current}
  <section class="panel" data-aws-s3-price-list={data.current.quote.version}>
    <h2>{t(data.locale, 'awsS3Price.version')} <bdi>{data.current.quote.version}</bdi></h2>
    <p class="muted">
      {t(data.locale, 'awsS3Price.published')} {@render time(data.current.quote.publishedAt)}
      {#if data.checkedAt} · {t(data.locale, 'catalogPrice.observed')} {@render time(data.checkedAt)}{/if}
    </p>
    <div class="price-cards">
      {#each data.current.quote.bands as band (band.rateCode)}
        <div>
          {@render bandDescription(band)}
          <p class="headline-value price-amount" data-aws-s3-rate={band.measure} data-amount={band.price}>{price(band)}</p>
          <p class="muted">{t(data.locale, 'awsS3Price.effective')} {@render time(band.effectiveAt)}</p>
          <p class="muted"><bdi>{band.sku}</bdi></p>
        </div>
      {/each}
    </div>
  </section>

  <section class="panel">
    <h2>{t(data.locale, 'catalogPrice.change')}</h2>
    {#if data.before && data.changes.length}
      <p class="muted">
        {t(data.locale, 'catalogPrice.priorObserved')} {@render time(data.before.observedAt)} ·
        {t(data.locale, 'awsS3Price.version')} <bdi>{data.before.quote.version}</bdi>
      </p>
      <ul class="price-cards changes">
        {#each data.changes as change ((change.after ?? change.before)?.rateCode + ':' + (change.after ? 'current' : 'previous'))}
          {@const band = change.after ?? change.before}
          {#if band}
            <li data-aws-s3-price-change>
              {@render bandDescription(band)}
              {#if !change.before}<p>{t(data.locale, 'awsS3Price.added')}</p>{/if}
              {#if !change.after}<p>{t(data.locale, 'awsS3Price.removed')}</p>{/if}
              <dl>
                {#if change.before}
                  <dt>{t(data.locale, 'catalogPrice.previous')}</dt>
                  <dd class="price-amount" data-prior={change.before.price}>{price(change.before)}</dd>
                  <dd>{t(data.locale, 'awsS3Price.effective')} {@render time(change.before.effectiveAt)}</dd>
                {/if}
                {#if change.after}
                  <dt>{t(data.locale, 'awsS3Price.current')}</dt>
                  <dd class="price-amount" data-current={change.after.price}>{price(change.after)}</dd>
                  <dd>{t(data.locale, 'awsS3Price.effective')} {@render time(change.after.effectiveAt)}</dd>
                {/if}
              </dl>
            </li>
          {/if}
        {/each}
      </ul>
    {:else}
      <p class="muted">{t(data.locale, 'awsS3Price.noChanges')}</p>
    {/if}
  </section>
{:else}
  <p class="panel" data-aws-s3-price-empty>{t(data.locale, 'catalogPrice.empty')}</p>
{/if}

<style>
  .price-cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
    gap: var(--space-4, 1rem);
  }

  .changes {
    list-style: none;
    padding: 0;
  }

  .price-amount {
    overflow-wrap: anywhere;
  }

  dd {
    margin-inline-start: 0;
  }
</style>
