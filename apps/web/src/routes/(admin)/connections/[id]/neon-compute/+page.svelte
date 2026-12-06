<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { formatCalendarDate, formatNumber, t } from '$lib/i18n';
  import MetricTimeSeries from '$lib/ui/MetricTimeSeries.svelte';
  import { collectionError, lookup } from '$lib/ui/measurements';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const locale = $derived(data.locale);
  const quote = $derived(data.quote);
  const observedTime = $derived(new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC'
  }));
  let pending = $state(false);

  const errorLabels = {
    invalid_range: 'history.invalidRange',
    no_data: 'neonCompute.noData',
    incomplete: 'neonCompute.incomplete',
    mixed_period: 'neonCompute.mixedPeriod',
    unsupported_plan: 'neonCompute.unsupportedPlan',
    credentials_changed: 'neonCompute.credentialsChanged',
    connectionNotFound: 'error.connectionNotFound',
    forbidden: 'error.forbidden'
  } as const;

  const submit: SubmitFunction = () => {
    pending = true;
    return async ({ update }) => {
      try {
        await update({ reset: false });
      } finally {
        pending = false;
      }
    };
  };

  function inclusiveEnd(exclusiveEnd: string): string {
    const end = new Date(exclusiveEnd);
    end.setUTCDate(end.getUTCDate() - 1);
    return end.toISOString().slice(0, 10);
  }

  function usage(value: string): string {
    return formatNumber(locale, value, { maximumFractionDigits: 100 });
  }

  function money({ amount, currency }: { amount: string; currency: 'USD' }): string {
    return formatNumber(locale, amount, { style: 'currency', currency, currencyDisplay: 'code', maximumFractionDigits: 100 });
  }

  function errorMessage(code: string): string {
    const key = lookup(errorLabels, code);
    return key ? t(locale, key) : collectionError(locale, code);
  }
</script>

<svelte:head>
  <title>{t(locale, 'neonCompute.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href={'/connections/' + encodeURIComponent(data.connection.id)}>{data.connection.label}</a>
    <h1>{t(locale, 'neonCompute.title')}</h1>
    <p class="page-description">{t(locale, 'neonCompute.scope')}</p>
  </div>
</header>

<section class="panel form-panel panel-detail" aria-labelledby="neon-compute-date-range">
  <h2 id="neon-compute-date-range">{t(locale, 'neonCompute.dateRange')}</h2>
  <p id="neon-compute-range-help">{t(locale, 'neonCompute.rangeHelp')}</p>
  <form class="filter-bar estimate-form" method="POST" use:enhance={submit} aria-busy={pending}
    aria-describedby="neon-compute-range-help">
    <label class="field">
      <span>{t(locale, 'common.from')}</span>
      <input type="date" name="from" value={form?.from ?? data.from} min={data.earliest} max={data.latest}
        required disabled={!data.canCheck || pending} aria-invalid={form?.error === 'invalid_range'} />
    </label>
    <label class="field">
      <span>{t(locale, 'common.to')}</span>
      <input type="date" name="to" value={form?.to ?? data.to} min={data.earliest} max={data.latest}
        required disabled={!data.canCheck || pending} aria-invalid={form?.error === 'invalid_range'} />
    </label>
    <button type="submit" class="button button-primary" disabled={!data.canCheck || pending}>
      {t(locale, pending ? 'neonCompute.checking' : 'neonCompute.check')}
    </button>
  </form>
  {#if form?.error}
    <p role="alert" class="estimate-error">
      {errorMessage(form.error)}
      {#if form.retryAt}
        {t(locale, 'cloudflareBilling.retryAfter', { when: observedTime.format(form.retryAt) + ' UTC' })}
      {/if}
    </p>
  {:else if !data.canCheck}
    <p role="status">{t(locale, 'neonCompute.unavailable')}</p>
  {/if}
</section>

{#snippet calendarDate(date: string)}
  <time datetime={date.slice(0, 10)}>{formatCalendarDate(locale, date)}</time>
{/snippet}

{#snippet columns(label: string)}
  <thead>
    <tr>
      <th scope="col">{label}</th>
      <th scope="col" class="number-column">{t(locale, 'neonCompute.cuSeconds')}</th>
      <th scope="col" class="number-column">{t(locale, 'neonCompute.estimatedCost')}</th>
    </tr>
  </thead>
{/snippet}

{#snippet values(row: { cuSeconds: string; estimatedCost: { amount: string; currency: 'USD' } })}
  <td class="numeric-value">{usage(row.cuSeconds)}</td>
  <td class="numeric-value">{money(row.estimatedCost)}</td>
{/snippet}

{#if quote}
  {@const lastDay = inclusiveEnd(quote.end)}
  {@const costLabel = t(locale, 'neonCompute.estimatedCost')}
  {@const usageLabel = t(locale, 'neonCompute.cuSeconds')}
  {@const dateLabel = t(locale, 'neonCompute.date')}
  <section class="quote-report" aria-labelledby="neon-compute-saved" data-neon-compute-quote>
    <div class="panel">
      <header class="panel-heading">
        <div>
          <h2 id="neon-compute-saved">{t(locale, 'neonCompute.saved')}</h2>
          <p>
            {@render calendarDate(quote.start)}
            {#if lastDay !== quote.start.slice(0, 10)}
              <span>–</span> {@render calendarDate(lastDay)}
            {/if}
            <span>UTC</span>
          </p>
        </div>
      </header>
      <dl class="overview-facts quote-totals">
        <div>
          <dt>{t(locale, 'neonCompute.subtotal')}</dt>
          <dd class="headline-value" data-neon-compute-total={quote.total.estimatedCost.amount}>
            {money(quote.total.estimatedCost)}
          </dd>
        </div>
        <div>
          <dt>{t(locale, 'neonCompute.cuSeconds')}</dt>
          <dd class="headline-value">{usage(quote.total.cuSeconds)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'neonCompute.projectCount')}</dt>
          <dd class="headline-value">{formatNumber(locale, quote.total.projectCount)}</dd>
        </div>
      </dl>
      <p class="panel-note">{t(locale, 'neonCompute.method')}</p>
      <dl class="data-facts quote-evidence">
        <div>
          <dt>{t(locale, 'neonCompute.plan')}</dt>
          <dd>{t(locale, quote.plan === 'launch' ? 'neonCompute.launch' : 'neonCompute.scale')}</dd>
        </div>
        <div>
          <dt>{t(locale, 'neonCompute.rate')}</dt>
          <dd>{money(quote.rate)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'neonCompute.effectiveDate')}</dt>
          <dd>{@render calendarDate(quote.rate.effectiveDate)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'neonCompute.observedAt')}</dt>
          <dd><time datetime={quote.observedAt}>{observedTime.format(new Date(quote.observedAt))}</time> UTC</dd>
        </div>
        <div>
          <dt>{t(locale, 'neonCompute.rateSource')}</dt>
          <dd><a href={quote.rate.sourceUrl}>{t(locale, 'neonCompute.pricing')}</a></dd>
        </div>
      </dl>
    </div>

    <section class="panel" aria-labelledby="neon-compute-daily">
      <header class="panel-heading">
        <h3 id="neon-compute-daily">{t(locale, 'neonCompute.byDay')}</h3>
      </header>
      <div class="daily-charts">
        <div role="group" aria-labelledby="neon-compute-daily-cost">
          <h4 id="neon-compute-daily-cost">{costLabel}</h4>
          <MetricTimeSeries {locale} timeZone="UTC" label={costLabel} {dateLabel} mode="bar" grain="daily"
            samples={quote.daily.map(day => ({ at: day.date, calendarDate: true, value: day.estimatedCost.amount }))}
            formatValue={(amount) => money({ amount, currency: quote.rate.currency })}
            formatAxisValue={(value) => formatNumber(locale, value, {
              style: 'currency', currency: quote.rate.currency, currencyDisplay: 'code', maximumSignificantDigits: 3
            })} />
        </div>
        <div role="group" aria-labelledby="neon-compute-daily-usage">
          <h4 id="neon-compute-daily-usage">{usageLabel}</h4>
          <MetricTimeSeries {locale} timeZone="UTC" label={usageLabel} {dateLabel} mode="bar" grain="daily"
            samples={quote.daily.map(day => ({ at: day.date, calendarDate: true, value: day.cuSeconds }))}
            formatValue={usage} />
        </div>
      </div>
    </section>

    <section class="panel" aria-labelledby="neon-compute-projects">
      <header class="panel-heading">
        <h3 id="neon-compute-projects">{t(locale, 'neonCompute.byProject')}</h3>
      </header>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling for an overflowing data table) -->
      <div class="table-scroll" role="region" aria-labelledby="neon-compute-projects" tabindex="0">
        <table>
          {@render columns(t(locale, 'neonCompute.projectId'))}
          <tbody>
            {#each quote.projects as project (project.id)}
              <tr>
                <th scope="row" class="project-id"><bdi>{project.id}</bdi></th>
                {@render values(project)}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>
  </section>
{:else}
  <p class="panel panel-empty">{t(locale, 'neonCompute.empty')}</p>
{/if}

<style>
  .estimate-form { margin-block: .75rem; padding: 0; }
  .estimate-form > .field { min-inline-size: min(100%, 9rem); }
  .estimate-error { color: var(--danger); }
  .quote-report { display: grid; gap: 1rem; }
  .quote-totals { padding-block: 1rem .75rem; }
  .quote-totals dt { color: var(--muted); }
  .quote-totals dd { margin-inline-start: 0; }
  .quote-evidence dd { overflow-wrap: anywhere; }
  .daily-charts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr));
    gap: 1rem;
    padding: 1rem;
  }
  .daily-charts > div { min-inline-size: 0; }
  .number-column { text-align: end; white-space: normal; }
  .project-id { overflow-wrap: anywhere; }
</style>
