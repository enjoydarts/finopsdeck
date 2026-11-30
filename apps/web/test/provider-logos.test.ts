import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { providerCatalog } from '../../../packages/providers/src/catalog.ts';
import { providerLogo } from '../src/lib/ui/provider-logo.ts';

test('provider logos are local artwork and match the catalog', async () => {
  const directory = new URL('../static/provider-logos/', import.meta.url);
  const available = providerCatalog.flatMap(provider => providerLogo(provider)?.file ?? []);
  const expected = available.sort();
  assert.deepEqual((await readdir(directory)).sort(), expected);
  assert.equal(providerLogo(providerCatalog.find(provider => provider.id === 'heroku'))?.website,'https://www.heroku.com/');

  for (const file of expected) {
    const svg = await readFile(new URL(file, directory), 'utf8');
    assert.match(svg, /<svg\b[^>]*\bviewBox=/, file);
    assert.doesNotMatch(svg, /<!DOCTYPE|<(?:script|foreignObject|iframe|text)\b|\son\w+\s*=|@import/i, file);
    // Some original vendor SVGs embed their mark as a raster image.
    const references = svg.replace(
      /(<image\b[^>]*?\s(?:xlink:)?href\s*=\s*)(["'])data:image\/(?:png|webp);base64,[A-Za-z0-9+/=]+\2/gi,
      '$1"#embedded-image"'
    );
    for (const reference of references.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']|url\(\s*["']?([^)'"\s]+)["']?\s*\)/gi)) {
      assert.match(reference[1] ?? reference[2]!, /^#[\w-]+$/, file);
    }
  }
});
