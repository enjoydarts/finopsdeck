<script lang="ts">
  import { onMount } from 'svelte';
  import PreferenceCombobox from './PreferenceCombobox.svelte';
  import { currencyOptions, zoneOptions } from './preference-options';
  import { localeNames, locales, t, type Locale } from '$lib/i18n';

  let { locale, timeZone, displayCurrency, showLanguage = true, searchable = false, timeZones, currencyCodes }: {
    locale: Locale;
    timeZone: string;
    displayCurrency: string;
    showLanguage?: boolean;
    searchable?: boolean;
    timeZones?: string[];
    currencyCodes?: string[];
  } = $props();

  let availableZones = $derived(timeZones ?? Intl.supportedValuesOf('timeZone'));
  let availableCurrencies = $derived(currencyCodes ?? Intl.supportedValuesOf('currency'));
  let zones = $derived([...new Set(['UTC', ...availableZones, timeZone])]);
  let currencies = $derived(availableCurrencies.includes(displayCurrency)
    ? availableCurrencies
    : [displayCurrency, ...availableCurrencies]);
  let mounted = $state(false);
  onMount(() => { mounted = true; });
  let enhanced = $derived(searchable && mounted);
  let localizedZones = $derived(enhanced ? zoneOptions(locale, zones) : []);
  let localizedCurrencies = $derived(enhanced ? currencyOptions(locale, currencies) : []);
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
{#if enhanced}
  <PreferenceCombobox name="timeZone" label={t(locale, 'common.timeZone')} initial={timeZone}
    hint={t(locale, 'settings.timeZoneHint')} searchLabel={t(locale, 'common.search')}
    noResults={t(locale, 'settings.noResults')} chooseLabel={t(locale, 'settings.chooseOption')} options={localizedZones} />
  <PreferenceCombobox name="displayCurrency" label={t(locale, 'common.currency')} initial={displayCurrency}
    hint={t(locale, 'settings.currencyHint')} searchLabel={t(locale, 'common.search')}
    noResults={t(locale, 'settings.noResults')} chooseLabel={t(locale, 'settings.chooseOption')} options={localizedCurrencies} />
{:else}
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
{/if}
