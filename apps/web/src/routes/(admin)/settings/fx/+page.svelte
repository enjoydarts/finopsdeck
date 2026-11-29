<script lang="ts">
  import { formatNumber, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);
  const rateDate = (date: string) => new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium', timeZone: 'UTC'
  }).format(new Date(date));
</script>

<svelte:head>
  <title>{t(locale, 'fx.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'fx.title')}</h1>
    <p class="page-description">{t(locale, 'fx.description')}</p>
  </div>
  <a class="button button-secondary" href="/settings">{t(locale, 'common.back')}</a>
</header>

<FormFeedback {locale} feedback={form} />

<form class="panel form-panel stack-form" method="POST" action="?/save">
  <label class="field">
    <span>{t(locale, 'fx.base')}</span>
    <select name="base" value={data.settings.displayCurrency === 'USD' ? 'EUR' : 'USD'} required>
      {#each data.currencies as code (code)}
        <option value={code}>{code}</option>
      {/each}
    </select>
  </label>
  <label class="field">
    <span>{t(locale, 'fx.quote')}</span>
    <select name="quote" value={data.settings.displayCurrency} required>
      {#each data.currencies as code (code)}
        <option value={code}>{code}</option>
      {/each}
    </select>
  </label>
  <label class="field">
    <span>{t(locale, 'fx.date')}</span>
    <input type="date" name="date" required />
  </label>
  <label class="field">
    <span>{t(locale, 'fx.rate')}</span>
    <input name="rate" inputmode="decimal" maxlength="31" aria-describedby="fx-rate-hint" required />
    <small id="fx-rate-hint">{t(locale, 'fx.rateHint')}</small>
  </label>
  <label class="field">
    <span>{t(locale, 'fx.source')}</span>
    <input name="source" maxlength="120" required />
  </label>
  <div><button class="button button-primary" type="submit">{t(locale, 'common.save')}</button></div>
</form>

<section class="panel" aria-label={t(locale, 'fx.title')}>
  {#if data.rates.length}
    <ul class="record-list">
      {#each data.rates as entry ([entry.base, entry.quote, entry.date].join(':'))}
        <li>
          <div>
            <p class="record-name">{entry.base} → {entry.quote} · {formatNumber(locale, entry.rate, { maximumFractionDigits: 18 })}</p>
            <p class="table-secondary">
              <time datetime={entry.date}>{rateDate(entry.date)}</time> · {entry.source}
            </p>
          </div>
          <form method="POST" action="?/remove">
            <input type="hidden" name="base" value={entry.base} />
            <input type="hidden" name="quote" value={entry.quote} />
            <input type="hidden" name="date" value={entry.date} />
            <button type="submit" class="button button-secondary button-compact">{t(locale, 'fx.remove')}</button>
          </form>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="panel-empty">{t(locale, 'fx.empty')}</p>
  {/if}
</section>
