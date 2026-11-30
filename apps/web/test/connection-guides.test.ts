import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providerCatalog } from '../../../packages/providers/src/catalog.ts';
import { connectionGuides } from '../../../packages/providers/src/connection-guides.ts';

test('each provider that takes credentials has concrete steps for every field', () => {
  const providers = providerCatalog.filter((provider) => provider.fields.length > 0);
  assert.deepEqual([...connectionGuides.keys()].sort(), providers.map((provider) => provider.id).sort());
  for (const provider of providers) {
    const guide = connectionGuides.get(provider.id)!;
    const url = new URL(guide.url);
    assert.equal(url.protocol, 'https:', provider.id);
    assert.ok(guide.steps.some(([action]) => action !== 'copy'), provider.id);
    assert.ok(guide.steps.every(([, value]) => value.trim().length), provider.id);
    const fields = guide.steps.flatMap((step) => step[0] === 'copy' ? [step[2]] : []);
    assert.deepEqual(fields.sort(), provider.fields.map((field) => field.id).sort(), provider.id);
  }
});
