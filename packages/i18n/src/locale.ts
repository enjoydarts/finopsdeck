export const locales = ['en', 'ja', 'zh-CN', 'zh-TW', 'es', 'it', 'fr', 'de', 'ko', 'pt'] as const;
export type Locale = (typeof locales)[number];

export const localeNames: Readonly<Record<Locale, string>> = {
  en: 'English',
  ja: '日本語',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  es: 'Español',
  it: 'Italiano',
  fr: 'Français',
  de: 'Deutsch',
  ko: '한국어',
  pt: 'Português',
};

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(localeNames, value);
}

const quality = /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i;
const traditionalRegions = new Set(['TW', 'HK', 'MO']);

export function resolveLocale(saved: unknown, cookie: unknown, header?: string | null): Locale {
  if (isLocale(saved)) return saved;
  if (isLocale(cookie)) return cookie;

  const candidates = (header ?? '').split(',').map((entry) => {
    const [tag, parameter, ...extra] = entry.split(';');
    const q = parameter === undefined ? 1 : Number(quality.exec(parameter.trim())?.[1] ?? 0);
    return { tag: tag.trim(), weight: extra.length === 0 ? q : 0 };
  });
  candidates.sort((a, b) => b.weight - a.weight);

  for (const { tag, weight } of candidates) {
    if (!weight) break;
    let candidate: Intl.Locale;
    try {
      candidate = new Intl.Locale(tag);
    } catch {
      continue;
    }
    if (candidate.language === 'zh') {
      if (candidate.script === 'Hant') return 'zh-TW';
      if (candidate.script === 'Hans') return 'zh-CN';
      if (candidate.region && traditionalRegions.has(candidate.region)) return 'zh-TW';
      return 'zh-CN';
    }
    if (isLocale(candidate.language)) return candidate.language;
  }

  return 'en';
}
