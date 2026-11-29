<script lang="ts">
  import { localeNames, locales, t, type Locale } from '$lib/i18n';

  let { locale, timeZone, displayCurrency, showLanguage = true, timeZones, currencyCodes }: {
    locale: Locale;
    timeZone: string;
    displayCurrency: string;
    showLanguage?: boolean;
    timeZones?: string[];
    currencyCodes?: string[];
  } = $props();

  let availableZones = $derived(timeZones ?? Intl.supportedValuesOf('timeZone'));
  let availableCurrencies = $derived(currencyCodes ?? Intl.supportedValuesOf('currency'));
  let zones = $derived([...new Set(['UTC', ...availableZones, timeZone])]);
  let currencies = $derived(availableCurrencies.includes(displayCurrency)
    ? availableCurrencies
    : [displayCurrency, ...availableCurrencies]);
</script>

{#if showLanguage}
  <label class="field">
    <span>{t(locale, 'common.language')}</span>
    <select name="locale" value={locale} required>
      {#each locales as language (language)}
        <option value={language} lang={language}>{localeNames[language]}</option>
      {/each}
    </select>
  </label>
{:else}
  <input type="hidden" name="locale" value={locale} />
{/if}
<label class="field">
  <span>{t(locale, 'common.timeZone')}</span>
  <select name="timeZone" value={timeZone} required>
    {#each zones as zone (zone)}
      <option value={zone}>{zone}</option>
    {/each}
  </select>
  {#if showLanguage}
    <small>{t(locale, 'settings.timeZoneHint')}</small>
  {/if}
</label>
<label class="field">
  <span>{t(locale, 'common.currency')}</span>
  <select name="displayCurrency" value={displayCurrency} required>
    {#each currencies as currency (currency)}
      <option value={currency}>{currency}</option>
    {/each}
  </select>
  {#if showLanguage}
    <small>{t(locale, 'settings.currencyHint')}</small>
  {/if}
</label>
