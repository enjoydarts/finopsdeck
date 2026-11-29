import { isLocale, type Locale } from '../../i18n/src/locale.ts';

export interface Preferences {
  locale: Locale | null;
  timeZone: string;
  displayCurrency: string;
}

export const defaultPreferences: Preferences = { locale: null, timeZone: 'UTC', displayCurrency: 'USD' };
const currencies = new Set(Intl.supportedValuesOf('currency'));

export function validatePreferences(locale: unknown, timeZone: unknown, displayCurrency: unknown): Preferences | null {
  if (!isLocale(locale) || typeof timeZone !== 'string' || typeof displayCurrency !== 'string') return null;
  if (!/^(?:UTC|[A-Za-z][A-Za-z_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/.test(timeZone) || !currencies.has(displayCurrency)) return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return { locale, timeZone, displayCurrency };
  } catch {
    return null;
  }
}

export function actionOriginAccepted(origin: string | null, requestedOrigin: string, configuredOrigin?: string): boolean {
  if (!origin) return false;
  if (configuredOrigin) return origin === configuredOrigin && requestedOrigin === configuredOrigin;
  return origin === requestedOrigin && (requestedOrigin.startsWith('https://') || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(requestedOrigin));
}
