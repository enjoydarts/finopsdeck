import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { providerCatalog } from '../../../packages/providers/src/catalog.ts';

test('every external provider has a self-contained local SVG logo', async () => {
  const directory = new URL('../static/provider-logos/', import.meta.url);
  const expected = providerCatalog.filter(provider => !provider.synthetic).map(provider => provider.id + '.svg').sort();
  assert.deepEqual((await readdir(directory)).sort(), expected);

  for (const file of expected) {
    const svg = await readFile(new URL(file, directory), 'utf8');
    assert.match(svg, /<svg\b[^>]*\bviewBox=/, file);
    assert.doesNotMatch(svg, /<!DOCTYPE|<(?:script|foreignObject|iframe)\b|\son\w+\s*=/i, file);
    for (const reference of svg.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']|url\(\s*["']?([^)'"\s]+)["']?\s*\)/gi)) {
      assert.match(reference[1] ?? reference[2]!, /^#[\w-]+$/, file);
    }
  }
});
