import type { Locale } from '../../../../../packages/i18n/src/index.ts';
import { providerCatalog, providerText } from '../../../../../packages/providers/src/public.ts';

export function sortedProviderCatalog(locale: Locale) {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const entries = providerCatalog.map(provider => ({ provider, name: providerText(locale, provider.id, 'name') }));
  return entries.sort((a,b) =>
    Number(a.provider.synthetic) - Number(b.provider.synthetic) ||
    collator.compare(a.name,b.name) || a.provider.id.localeCompare(b.provider.id,'en')
  ).map(({ provider }) => provider);
}
