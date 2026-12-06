<script lang="ts">
  import type { Snippet } from 'svelte';
  import { exactNumberFormatter, t, type Locale } from '$lib/i18n';
  import type { NeonTransferQuote } from '$lib/server/neon-transfer-quote';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import { multiplyDecimal } from '../../../../../../../../packages/pricing/src/decimal.ts';

  const { quote, locale, lastDay, calendarDate, timestamp }: {
    quote: NeonTransferQuote;
    locale: Locale;
    lastDay: string;
    calendarDate: Snippet<[string]>;
    timestamp: Snippet<[string]>;
  } = $props();

  type TransferAmounts = Pick<NeonTransferQuote, 'publicTransfer' | 'privateTransfer'>;
  type TransferReading = TransferAmounts['publicTransfer'];

  const count = $derived(new Intl.NumberFormat(locale).format);
  const usd = $derived(exactNumberFormatter(locale, 'USD'));
  const usage = $derived(exactNumberFormatter(locale));
  const usdAxis = $derived(new Intl.NumberFormat(locale, {
    style: 'currency', currency: 'USD', currencyDisplay: 'code', maximumSignificantDigits: 3
  }).format);

  const unavailableState = {
    incomplete: 'neonTransferEstimate.incomplete',
    not_applicable: 'neonTransferEstimate.privateUnavailable'
  } as const;
  const startsAtMidnight = $derived(quote.periodStart.endsWith('T00:00:00.000Z'));

  function gigabytes(bytes: string): string {
    return usage(multiplyDecimal(bytes, '0.000000001'));
  }
</script>

{#snippet periodTimestamp(value: string)}
  {#if value.length > 24}
    <time datetime={value}>{value}</time>
  {:else}
    {@render timestamp(value)}
  {/if}
{/snippet}

{#snippet reportRow(kind: 'public' | 'private', reading: TransferReading, showRate: boolean)}
  {@const rate = kind === 'public' ? quote.publicRate : quote.privateRate}
  <tr data-neon-transfer-report={kind} data-transfer-state={reading.state}
    data-transfer-reported={reading.reported} data-transfer-expected={reading.expected}>
    <th scope="row">{t(locale, kind === 'public' ? 'neonTransferEstimate.public' : 'neonTransferEstimate.private')}</th>
    {#if showRate}
      <td class="numeric-value">
        {#if rate === null}{t(locale, 'common.unavailable')}{:else}<bdi>{usd(rate)}</bdi>{/if}
      </td>
    {/if}
    <td class="numeric-value">
      {t(locale, 'neonStorageEstimate.coverageCount', {
        reported: count(reading.reported), expected: count(reading.expected)
      })}
    </td>
    <td class="numeric-value" data-transfer-observed-bytes={reading.observedBytes ?? undefined}>
      {#if reading.observedBytes === null}
        {t(locale, 'history.noData')}
      {:else}
        <bdi>{gigabytes(reading.observedBytes)}</bdi>
        {#if reading.reported < reading.expected}
          <span class="reading-note">{t(locale, 'neonStorageEstimate.partial')}</span>
        {/if}
      {/if}
    </td>
    <td class="numeric-value" data-transfer-billable-bytes={reading.billableBytes ?? undefined}>
      {#if reading.billableBytes === null}{t(locale, 'common.unavailable')}{:else}<bdi>{gigabytes(reading.billableBytes)}</bdi>{/if}
    </td>
    <td class="numeric-value" data-transfer-cost={reading.estimatedCost?.amount}>
      {#if reading.estimatedCost}
        <bdi>{usd(reading.estimatedCost.amount)}</bdi>
      {:else if reading.state === 'opening_required'}
        <span class="reading-note">
          {t(locale, startsAtMidnight ? 'neonTransferEstimate.openingRequired' : 'neonTransferEstimate.openingUnaligned')}
        </span>
      {:else if reading.state !== 'ready'}
        <span class="reading-note">{t(locale, unavailableState[reading.state])}</span>
      {:else}
        {t(locale, 'common.unavailable')}
      {/if}
    </td>
  </tr>
{/snippet}

{#snippet transferTable(amounts: TransferAmounts, labelledBy: string, showRate: boolean)}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
  <div class="table-scroll" role="region" aria-labelledby={labelledBy} tabindex="0">
    <table>
      <thead>
        <tr>
          <th scope="col">{t(locale, 'neonTransferEstimate.type')}</th>
          {#if showRate}
            <th scope="col" class="number-column">{t(locale, 'neonTransferEstimate.rate')}</th>
          {/if}
          <th scope="col" class="number-column">{t(locale, 'metric.coverage')}</th>
          <th scope="col" class="number-column">{t(locale, 'neonTransferEstimate.observed')}</th>
          <th scope="col" class="number-column">{t(locale, 'neonTransferEstimate.billable')}</th>
          <th scope="col" class="number-column">{t(locale, 'neonCompute.estimatedCost')}</th>
        </tr>
      </thead>
      <tbody>
        {@render reportRow('public', amounts.publicTransfer, showRate)}
        {@render reportRow('private', amounts.privateTransfer, showRate)}
      </tbody>
    </table>
  </div>
{/snippet}

{#snippet dailyChart(kind: 'public' | 'private')}
  {@const label = t(locale, kind === 'public' ? 'neonTransferEstimate.public' : 'neonTransferEstimate.private')}
  <div data-neon-transfer-report={kind}>
    <MetricTimeSeries {locale} timeZone="UTC" {label} dateLabel={t(locale, 'neonCompute.date')}
      disclosureLabel={label} mode="bar" grain="daily"
      samples={quote.daily.map(day => ({
        at: day.date,
        calendarDate: true,
        value: (kind === 'public' ? day.publicTransfer : day.privateTransfer).estimatedCost?.amount ?? null
      }))}
      formatValue={usd} formatAxisValue={usdAxis} />
  </div>
{/snippet}

<section class="quote-report" aria-labelledby="neon-transfer-saved" data-neon-transfer-quote>
  <div class="panel">
    <header class="panel-heading">
      <div>
        <h2 id="neon-transfer-saved">{t(locale, 'neonTransferEstimate.saved')}</h2>
        <p>
          {@render calendarDate(quote.start)}
          {#if lastDay !== quote.start.slice(0, 10)}
            <span>–</span> {@render calendarDate(lastDay)}
          {/if}
          <span>UTC</span>
        </p>
      </div>
    </header>

    <dl class="overview-facts">
      <div>
        <dt>{t(locale, 'neonTransferEstimate.subtotal')}</dt>
        <dd data-neon-transfer-total={quote.total?.amount ?? ''}>
          {#if quote.total}
            <bdi class="headline-value">{usd(quote.total.amount)}</bdi>
          {:else}
            {t(locale, 'neonTransferEstimate.totalUnavailable')}
          {/if}
        </dd>
      </div>
    </dl>

    <dl class="data-facts">
      <div>
        <dt>{t(locale, 'neonCompute.plan')}</dt>
        <dd>{t(locale, quote.plan === 'launch' ? 'neonCompute.launch' : 'neonCompute.scale')}</dd>
      </div>
      <div>
        <dt>{t(locale, 'metric.periodStart')}</dt>
        <dd>{@render periodTimestamp(quote.periodStart)}</dd>
      </div>
      <div>
        <dt>{t(locale, 'metric.periodEnd')}</dt>
        <dd>
          {#if quote.periodEnd}{@render periodTimestamp(quote.periodEnd)}{:else}{t(locale, 'neonStorageEstimate.openPeriod')}{/if}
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
          <a href={quote.rateSourceUrl}>{t(locale, 'neonCompute.pricing')}</a>
          <a href="https://neon.com/docs/introduction/usage-calculations#public-transfer-allowance">{t(locale, 'neonTransferEstimate.calculations')}</a>
          <a href="https://neon.com/docs/changelog#lower-egress-pricing">{t(locale, 'neonTransferEstimate.rateChange')}</a>
        </dd>
      </div>
    </dl>
    <p class="panel-note">{t(locale, 'neonTransferEstimate.rateBasis')}</p>
    <p class="panel-note">
      {t(locale, 'neonTransferEstimate.publicMethod', { allowance: gigabytes(quote.publicAllowanceBytes) })}
      {#if quote.privateRate !== null}{t(locale, 'neonTransferEstimate.privateMethod')}{/if}
    </p>
    {@render transferTable(quote, 'neon-transfer-saved', true)}
  </div>

  <section class="panel" aria-labelledby="neon-transfer-daily" data-neon-transfer-daily>
    <header class="panel-heading">
      <h3 id="neon-transfer-daily">{t(locale, 'neonTransferEstimate.daily')}</h3>
    </header>
    <p class="panel-note">{t(locale, 'neonTransferEstimate.gaps')}</p>
    <div class="transfer-charts">
      {@render dailyChart('public')}
      {#if quote.privateRate !== null}{@render dailyChart('private')}{/if}
    </div>
  </section>

  <section class="panel" aria-labelledby="neon-transfer-projects">
    <header class="panel-heading">
      <h3 id="neon-transfer-projects">{t(locale, 'neonCompute.byProject')}</h3>
    </header>
    {#each quote.projects as project (project.id)}
      {@const id = 'neon-transfer-project-' + project.id}
      <details data-neon-transfer-project={project.id}>
        <summary {id}><bdi>{project.id}</bdi></summary>
        <dl class="data-facts allowance-facts">
          <div>
            <dt>{t(locale, 'neonTransferEstimate.remaining')}</dt>
            <dd data-transfer-allowance-bytes={project.remainingPublicAllowanceBytes ?? undefined}>
              {#if project.remainingPublicAllowanceBytes === null}
                {t(locale, 'common.unavailable')}
              {:else}
                <bdi>{gigabytes(project.remainingPublicAllowanceBytes)}</bdi>
              {/if}
            </dd>
          </div>
        </dl>
        {@render transferTable(project, id, false)}
      </details>
    {/each}
  </section>
</section>

<style>
  .quote-report { display: grid; gap: 1rem; }
  .data-facts a { display: block; }
  .number-column { text-align: end; white-space: normal; }
  .numeric-value { overflow-wrap: anywhere; }
  .reading-note { display: block; color: var(--muted); white-space: normal; }
  .transfer-charts { padding: 0 1rem .75rem; }
  .allowance-facts { padding-block-start: 0; }
  details + details { border-block-start: 1px solid var(--border); }
  summary { padding: .8rem 1rem; cursor: pointer; overflow-wrap: anywhere; }
</style>
