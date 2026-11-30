import type { Manifest } from '../../../../../packages/providers/src/public.ts';

// These providers reserve logo reuse for authorized third parties. See docs/provider-logo-sources.md.
const restricted = new Set(['oci','leaseweb','bulksms','scraperapi','brightdata']);

export function providerLogo(provider: Pick<Manifest,'id' | 'synthetic'> | undefined) {
  if (!provider || provider.synthetic || restricted.has(provider.id)) return undefined;
  return {
    file: provider.id + '.svg',
    website: provider.id === 'heroku' ? 'https://www.heroku.com/' : undefined
  };
}
