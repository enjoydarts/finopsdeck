import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sortedProviderCatalog } from '../src/lib/ui/provider-order.ts';
import { providerCatalog, providerText } from '../../../packages/providers/src/public.ts';

test('provider selection follows the translated names and keeps the synthetic entry last', () => {
  for (const locale of ['en','ja','zh-CN','zh-TW','es','it','fr','de','ko','pt'] as const) {
    const ordered = sortedProviderCatalog(locale);
    assert.equal(ordered.at(-1)?.id,'fixture',locale);
    assert.deepEqual(new Set(ordered.map(provider => provider.id)),new Set(providerCatalog.map(provider => provider.id)),locale);

    const collator = new Intl.Collator(locale,{numeric:true,sensitivity:'base'});
    const external = ordered.filter(provider => !provider.synthetic);
    for (const [index, current] of external.entries()) {
      if (index === 0) continue;
      const before = providerText(locale,external[index - 1]!.id,'name');
      const after = providerText(locale,current.id,'name');
      assert.ok(collator.compare(before,after) <= 0,`${locale}: ${before} before ${after}`);
    }
  }
});
