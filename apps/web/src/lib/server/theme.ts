export type ThemePreference = 'system' | 'light' | 'dark';
export const themeCookie = 'finopsdeck_theme';

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function themePreference(value: unknown): ThemePreference {
  return isThemePreference(value) ? value : 'system';
}

const sections = new Set(['usage', 'costs', 'projects', 'connections', 'providers', 'alerts', 'settings', 'login', 'setup']);

export function appearanceReturnTo(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('/') ||
    value.startsWith('//') || /[\\\x00-\x20\x7f]/.test(value)) return '/';
  const base = 'https://finopsdeck.invalid';
  const url = new URL(value, base);
  const [, section] = url.pathname.split('/');
  if (url.origin !== base || (url.pathname !== '/' && !sections.has(section))) return '/';
  return url.pathname + url.search;
}
