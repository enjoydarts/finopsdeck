<script lang="ts">
  import type { Snippet } from 'svelte';
  import { exactNumberFormatter, t, type Locale, type PlainMessageKey } from '$lib/i18n';
  import type { NeonStorageComponent, NeonStorageQuote } from '$lib/server/neon-storage-quote';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import { multiplyDecimal } from '../../../../../../../../packages/pricing/src/decimal.ts';

  const { quote, locale, lastDay, calendarDate, timestamp }: {
    quote: NeonStorageQuote;
    locale: Locale;
    lastDay: string;
    calendarDate: Snippet<[string]>;
    timestamp: Snippet<[string]>;
  } = $props();

  const count = $derived(new Intl.NumberFormat(locale).format);
  const usd = $derived(exactNumberFormatter(locale, 'USD'));
  const usage = $derived(exactNumberFormatter(locale));
  const usdAxis = $derived(new Intl.NumberFormat(locale, {
    style: 'currency', currency: 'USD', currencyDisplay: 'code', maximumSignificantDigits: 3
  }).format);

  const meterLabel = {
    root_branch_bytes_month: 'neonStorageEstimate.root',
    child_branch_bytes_month: 'neonStorageEstimate.child',
    instant_restore_bytes_month: 'neonStorageEstimate.restore',
    snapshot_storage_bytes_month: 'neonStorageEstimate.snapshot',
    object_storage_bytes_month: 'neonStorageEstimate.object'
  } as const satisfies Record<NeonStorageComponent['meter'], PlainMessageKey>;
</script>

{#snippet meterTable(components: NeonStorageComponent[], labelledBy: string, showRate: boolean)}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-labelledby={labelledBy} tabindex="0">
    <table>
      <thead>
        <tr>
          <th scope="col">{t(locale, 'neonStorageEstimate.meter')}</th>
          {#if showRate}
            <th scope="col" class="number-column">{t(locale, 'neonStorageEstimate.rate')}</th>
          {/if}
          <th scope="col" class="number-column">{t(locale, 'metric.coverage')}</th>
          <th scope="col" class="number-column">{t(locale, 'neonStorageEstimate.gbMonths')}</th>
          <th scope="col" class="number-column">{t(locale, 'neonCompute.estimatedCost')}</th>
        </tr>
      </thead>
      <tbody>
        {#each components as component (component.meter)}
          <tr data-storage-meter={component.meter}>
            <th scope="row">{t(locale, meterLabel[component.meter])}</th>
            {#if showRate}
              <td class="numeric-value"><bdi>{usd(component.rate)}</bdi></td>
            {/if}
            <td class="numeric-value">
              {t(locale, 'neonStorageEstimate.coverageCount', {
                reported: count(component.reported),
                expected: count(component.expected)
              })}
            </td>
            <td class="numeric-value" data-storage-byte-months={component.observedByteMonths ?? undefined}>
              {#if component.observedByteMonths === null}
                {t(locale, 'history.noData')}
              {:else}
                <bdi>{usage(multiplyDecimal(component.observedByteMonths, '0.000000001'))}</bdi>
                {#if component.reported < component.expected}
                  <span class="partial">{t(locale, 'neonStorageEstimate.partial')}</span>
                {/if}
              {/if}
            </td>
            <td class="numeric-value" data-storage-cost={component.estimatedCost?.amount}>
              {#if component.estimatedCost}
                <bdi>{usd(component.estimatedCost.amount)}</bdi>
              {:else}
                {t(locale, 'common.unavailable')}
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/snippet}

<section class="quote-report" aria-labelledby="neon-storage-saved" data-neon-storage-quote>
  <div class="panel">
    <header class="panel-heading">
      <div>
        <h2 id="neon-storage-saved">{t(locale, 'neonStorageEstimate.saved')}</h2>
        <p>
          {@render calendarDate(quote.start)}
          {#if lastDay !== quote.start.slice(0, 10)}
            <span>–</span> {@render calendarDate(lastDay)}
          {/if}
          <span>UTC</span>
        </p>
      </div>
    </header>

    {#if quote.total}
      <dl class="overview-facts">
        <div>
          <dt>{t(locale, 'neonStorageEstimate.subtotal')}</dt>
          <dd class="headline-value" data-neon-storage-total={quote.total.amount}>
            <bdi>{usd(quote.total.amount)}</bdi>
          </dd>
        </div>
      </dl>
    {:else}
      <p class="panel-note total-unavailable">{t(locale, 'neonStorageEstimate.totalUnavailable')}</p>
    {/if}

    <dl class="data-facts">
      <div>
        <dt>{t(locale, 'neonCompute.plan')}</dt>
        <dd>{t(locale, quote.plan === 'launch' ? 'neonCompute.launch' : 'neonCompute.scale')}</dd>
      </div>
      <div>
        <dt>{t(locale, 'metric.periodStart')}</dt>
        <dd>{@render timestamp(quote.periodStart)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'metric.periodEnd')}</dt>
        <dd>
          {#if quote.periodEnd}{@render timestamp(quote.periodEnd)}{:else}{t(locale, 'neonStorageEstimate.openPeriod')}{/if}
        </dd>
      </div>
      <div>
        <dt>{t(locale, 'neonCompute.observedAt')}</dt>
        <dd>{@render timestamp(quote.observedAt)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'neonStorageEstimate.rateChecked')}</dt>
        <dd>{@render calendarDate(quote.rateCheckedOn)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'neonCompute.rateSource')}</dt>
        <dd>
          <a href="https://neon.com/docs/introduction/usage-calculations">{t(locale, 'neonCompute.pricing')}</a>
          <a href={quote.rateSourceUrl}>{t(locale, 'neonStorageEstimate.objectPricing')}</a>
        </dd>
      </div>
    </dl>
    <p class="panel-note">{t(locale, 'neonStorageEstimate.method')}</p>
    {@render meterTable(quote.components, 'neon-storage-saved', true)}
  </div>

  <section class="panel" aria-labelledby="neon-storage-daily" data-neon-storage-daily>
    <header class="panel-heading">
      <h3 id="neon-storage-daily">{t(locale, 'neonStorageEstimate.daily')}</h3>
    </header>
    <div class="meter-charts">
      {#each quote.components as component (component.meter)}
        {@const label = t(locale, meterLabel[component.meter])}
        <div data-storage-meter={component.meter}>
          <MetricTimeSeries {locale} timeZone="UTC" {label} dateLabel={t(locale, 'neonCompute.date')}
            disclosureLabel={label} mode="bar" grain="daily"
            samples={quote.daily.map(day => ({
              at: day.date,
              calendarDate: true,
              value: day.components.find(detail => detail.meter === component.meter)?.estimatedCost?.amount ?? null
            }))}
            formatValue={usd} formatAxisValue={usdAxis} />
        </div>
      {/each}
    </div>
  </section>

  <section class="panel" aria-labelledby="neon-storage-projects">
    <header class="panel-heading">
      <h3 id="neon-storage-projects">{t(locale, 'neonCompute.byProject')}</h3>
    </header>
    {#each quote.projects as project (project.id)}
      {@const id = 'neon-storage-project-' + project.id}
      <details data-neon-storage-project={project.id}>
        <summary {id}><bdi>{project.id}</bdi></summary>
        {@render meterTable(project.components, id, false)}
      </details>
    {/each}
  </section>
</section>

<style>
  .quote-report { display: grid; gap: 1rem; }
  .total-unavailable { margin-block-start: 1rem; }
  .data-facts a { display: block; }
  .number-column { text-align: end; white-space: normal; }
  .partial { display: block; color: var(--muted); font-size: .78rem; }
  .numeric-value { overflow-wrap: anywhere; }
  .meter-charts { padding: 0 1rem .75rem; }
  details + details { border-block-start: 1px solid var(--border); }
  summary { padding: .8rem 1rem; cursor: pointer; overflow-wrap: anywhere; }
</style>
