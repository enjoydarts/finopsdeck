import type { Locale } from '../../../../../packages/i18n/src/locale.ts';

// Some ICU versions list the former IANA primary name even when the new name is supported.
const renamedZones: Record<string, string> = {
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton'
};

const supportedRenames = new Map(Object.entries(renamedZones).filter(([, zone]) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}));

export function preferredTimeZone(zone: string): string {
  const resolved = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
  return supportedRenames.get(resolved) ?? resolved;
}

const popularZones = ['UTC', 'Asia/Tokyo', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Paris', 'Asia/Shanghai'];
const popularCurrencies = ['USD', 'EUR', 'JPY', 'GBP', 'CNY', 'KRW'];
export function preferenceCodes(currentZone: string, currentCurrency: string) {
  const selectedZone = preferredTimeZone(currentZone);
  const zones = Intl.supportedValuesOf('timeZone').map(zone => supportedRenames.get(zone) ?? zone).sort();
  return {
    selectedZone,
    timeZones: [...new Set([...popularZones, ...zones, selectedZone])],
    currencies: [...new Set([...popularCurrencies, ...Intl.supportedValuesOf('currency'), currentCurrency])]
  };
}

export interface PreferenceOption { value: string; label: string; alias?: string }

export function zoneOptions(locale: Locale, zones: string[]): PreferenceOption[] {
  const now = new Date();
  return zones.map(value => {
    // Browser and Worker ICU data can differ. The saved IANA identifier remains selectable.
    let name: string | undefined;
    try {
      name = new Intl.DateTimeFormat(locale, { timeZone: value, timeZoneName: 'longGeneric' })
        .formatToParts(now).find(part => part.type === 'timeZoneName')?.value;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    const alias = Object.keys(renamedZones).find(old => renamedZones[old] === value);
    return { value, label: name ? value + ' · ' + name : value, ...(alias ? { alias } : {}) };
  });
}

export function currencyOptions(locale: Locale, codes: string[]): PreferenceOption[] {
  const names = new Intl.DisplayNames(locale, { type: 'currency' });
  return codes.map(value => {
    const symbol = new Intl.NumberFormat(locale, { style: 'currency', currency: value, currencyDisplay: 'narrowSymbol' })
      .formatToParts(0).find(part => part.type === 'currency')?.value;
    const name = names.of(value);
    return { value, label: [value, symbol !== value && symbol, name !== value && name].filter(Boolean).join(' · ') };
  });
}
