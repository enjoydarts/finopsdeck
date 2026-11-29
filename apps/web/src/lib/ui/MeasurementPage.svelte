<script lang="ts">
  import { page } from '$app/state';
  import { t, type Locale } from '$lib/i18n';
  import ObservationChart from './ObservationChart.svelte';
  import Observations from './Observations.svelte';
  import type { Measurement } from './measurements';

  let { section, locale, timeZone, metrics, history }: {
    section: 'usage' | 'costs';
    locale: Locale;
    timeZone: string;
    metrics: Measurement[];
    history: Measurement[];
  } = $props();

  const dates = /^(\d{4})-(\d{2})-(\d{2})$/;
  const isoDate = (value: string | null) => value && dates.test(value) ? value : '';
  let from = $derived(isoDate(page.url.searchParams.get('from')));
  let to = $derived(isoDate(page.url.searchParams.get('to')));
  let filtered = $derived(Boolean(from || to));
  let isCost = $derived(section === 'costs');
  let route = $derived('/' + section);
  let title = $derived(t(locale, isCost ? 'costs.title' : 'usage.title'));
  let description = $derived(t(locale, isCost ? 'costs.description' : 'usage.description'));

  let rows = $derived.by(() => {
    const dataset = filtered && history.length ? history : metrics;
    const formatter = new Intl.DateTimeFormat('en', {
      calendar: 'iso8601', numberingSystem: 'latn', timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
    });

    return dataset.filter((row) => {
      if ((row.kind === 'cost') !== isCost) return false;
      if (!filtered) return true;

      const parts = formatter.formatToParts(new Date(row.observedAt));
      const date = ['year', 'month', 'day'].map((part) => parts.find(({ type }) => type === part)?.value).join('-');
      return (!from || date >= from) && (!to || date <= to);
    });
  });
</script>

<svelte:head>
  <title>{title} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{title}</h1>
    <p class="page-description">{description}</p>
  </div>
  <details class="disclosure export-menu">
    <summary>{t(locale, 'common.exportAll')}</summary>
    <div class="disclosure-body">
      <a href="/api/v1/exports?format=csv" download>{t(locale, 'common.csv')}</a>
      <a href="/api/v1/exports?format=json" download>{t(locale, 'common.json')}</a>
    </div>
  </details>
</header>

<form class="panel filter-bar" action={route} method="GET" aria-label={t(locale, 'common.filters')}>
  <label class="field">
    <span>{t(locale, 'common.from')}</span>
    <input type="date" name="from" value={from} />
  </label>
  <label class="field">
    <span>{t(locale, 'common.to')}</span>
    <input type="date" name="to" value={to} />
  </label>
  <button class="button button-secondary" type="submit">{t(locale, 'common.apply')}</button>
  {#if filtered}
    <a class="button button-secondary" href={route}>{t(locale, 'common.clear')}</a>
  {/if}
</form>

{#if isCost}
  <ObservationChart {locale} {timeZone} {rows} />
{/if}

<Observations {locale} {timeZone} {rows}
  title={t(locale, isCost ? 'costs.observations' : 'usage.observations')}
  emptyText={t(locale, isCost ? 'costs.empty' : 'usage.empty')} detailed history={filtered} />
