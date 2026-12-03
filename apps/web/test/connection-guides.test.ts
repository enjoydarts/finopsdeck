import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providerCatalog } from '../../../packages/providers/src/catalog.ts';
import { connectionGuides, githubPersonalConnectionGuide, vercelTeamConnectionGuide } from '../../../packages/providers/src/connection-guides.ts';
import type { ConnectionGuide } from '../../../packages/providers/src/provider-registration.ts';

function assertGuide(guide: ConnectionGuide, fieldIds: readonly string[], reference: string) {
  assert.equal(new URL(guide.url).protocol, 'https:', reference);
  assert.ok(guide.steps.some(([action]) => action !== 'copy'), reference);
  assert.ok(guide.steps.every(([, value]) => value.trim().length), reference);
  const fields = guide.steps.flatMap((step) => step[0] === 'copy' ? [step[2]] : []);
  assert.deepEqual(fields.sort(), [...fieldIds].sort(), reference);
}

test('each provider that takes credentials has concrete steps for every field', () => {
  const providers = providerCatalog.filter((provider) => provider.fields.length > 0);
  assert.deepEqual([...connectionGuides.keys()].sort(), providers.map((provider) => provider.id).sort());
  for (const provider of providers) {
    const fields = provider.id === 'github' || provider.id === 'vercel'
      ? provider.connections.find(method => method.id === 'api_token')!.fields
      : provider.fields;
    assertGuide(connectionGuides.get(provider.id)!, fields.map(({id}) => id), provider.id);
  }
});

test('Vercel direct team guide covers the team credentials', () => {
  const vercel = providerCatalog.find(provider => provider.id === 'vercel')!;
  const method = vercel.connections.find(method => method.id === 'team');
  assert.ok(method);
  assertGuide(vercelTeamConnectionGuide, method.fields.map(({id}) => id), 'vercel/team');
});

test('GitHub personal guide covers every personal credential field', () => {
  const github = providerCatalog.find(provider => provider.id === 'github')!;
  const method = github.connections.find(method => method.id === 'personal');
  assert.ok(method);
  assertGuide(githubPersonalConnectionGuide, method.fields.map(({id}) => id), 'github/personal');
});
