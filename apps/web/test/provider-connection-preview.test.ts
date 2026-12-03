import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { isPlainMessageKey } from '../../../packages/i18n/src/index.ts';
import { findProviderContract, providerCatalog } from '../../../packages/providers/src/public.ts';
import { loadProviderConnectionPreview } from '../src/lib/server/provider-connection-preview.ts';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/0001_initial.sql', import.meta.url),'utf8'));
  const put = sqlite.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,last_collected_at,last_error,last_attempt_at)
    VALUES (?,?,? ,?,'2026-12-01T00:00:00.000Z',0,?,?,?)`);
  put.run('cloud-a','cloudflare','A prior success and later failure','partial','2026-12-01T06:00:00.000Z','unauthorized',1_796_200_000_000);
  put.run('cloud-b','cloudflare','B newly configured','pending',null,null,1_796_203_600_000);
  put.run('test-only','fixture','Synthetic account','connected','2026-12-01T12:00:00.000Z',null,null);
  put.run('other','vercel','Unrelated connection','connected','2026-12-01T12:00:00.000Z',null,null);
  sqlite.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)').run('cloud-a','local fixture marker');
  const reads: string[] = [];
  const db = {prepare(query: string) {
    reads.push(query);
    assert.match(query,/^\s*SELECT/i);
    assert.doesNotMatch(query,/credentials|lease_token|last_attempt_at/i);
    return {bind: (...args: SQLInputValue[]) => ({all: async () => ({results:sqlite.prepare(query).all(...args)})})};
  }} as unknown as D1Database;
  return {db,reads,[Symbol.dispose]:()=>sqlite.close()};
}

test('shows saved connection state, latest observation and current error together without cross-provider reads', async () => {
  using f = fixture();
  const preview = await loadProviderConnectionPreview(f.db,'cloudflare');
  assert.ok(preview);
  assert.equal(f.reads.length,1);
  assert.deepEqual(preview.recentConnections.map(({id,status,lastCollectedAt,lastError})=>({id,status,lastCollectedAt,lastError})),[
    {id:'cloud-a',status:'partial',lastCollectedAt:'2026-12-01T06:00:00.000Z',lastError:'unauthorized'},
    {id:'cloud-b',status:'pending',lastCollectedAt:null,lastError:null}
  ]);
  assert.doesNotMatch(JSON.stringify(preview),/local fixture marker|Synthetic account|Unrelated connection|createdAt/);
  assert.equal(await loadProviderConnectionPreview(f.db,'fixture'),null);
  assert.equal(await loadProviderConnectionPreview(f.db,'unknown'),null);
  assert.equal(f.reads.length,1);
});

test('projects SDK access and verification independently, keeping unknown plans and fixture-only evidence honest', async () => {
  using f = fixture();
  const cloudflare = (await loadProviderConnectionPreview(f.db,'cloudflare'))!;
  assert.deepEqual(cloudflare.capabilities.find(row=>row.id==='billing'),
    {id:'billing',state:'supported',level:'beta',checkedOn:'2026-11-30'});
  assert.deepEqual(cloudflare.capabilities.find(row=>row.id==='quotas'),
    {id:'quotas',state:'supported',level:'experimental',checkedOn:null});
  assert.ok(cloudflare.access.some(row => row.capabilities.includes('billing') && row.descriptionKey === 'connectionPreview.cloudflareBilling'));
  assert.ok(findProviderContract('cloudflare')!.verificationEvidence.every(entry=>entry.plan === null));
  const vercel = (await loadProviderConnectionPreview(f.db,'vercel'))!;
  assert.ok(vercel.metrics.some(row => row.key === 'vercel.daily_billed_cost' && row.grain === 'daily' && row.scope === 'account'));
  assert.ok(vercel.capabilities.some(row=>row.id==='nativeFocus' && row.level==='experimental' && row.checkedOn===null));
  assert.ok(vercel.access.some(row=>row.capabilities.includes('nativeFocus')));
  const anthropic = (await loadProviderConnectionPreview(f.db,'anthropic'))!;
  assert.match(anthropic.access.find(row=>row.descriptionKey==='connectionPreview.anthropicEnterprise')?.docsUrl ?? '',/analytics-api#get-access/);
  assert.match(anthropic.access.find(row=>row.descriptionKey==='connectionPreview.anthropicBeta')?.docsUrl ?? '',/\/analytics\/cost\/list$/);
  const tokens = anthropic.metrics.find(row=>row.key==='anthropic.daily_output_tokens');
  assert.deepEqual([tokens?.grain,tokens?.scope,tokens?.sourceDocsUrl],
    ['daily','account','https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api']);
  const posthog = (await loadProviderConnectionPreview(f.db,'posthog'))!;
  assert.equal(posthog.access.length,0);
  assert.equal(posthog.recentConnections.length,0);
});

test('GitHub personal preview discloses user reports without inheriting organization budget or verification', async () => {
  using f = fixture();
  const personal = await loadProviderConnectionPreview(f.db, 'github', 'personal');
  assert.ok(personal);
  assert.deepEqual(personal.capabilities, ['billing', 'usage', 'historicalUsage'].map(id => ({
    id, state: 'supported', level: 'experimental', checkedOn: null
  })));
  assert.match(personal.docsUrl ?? '', /#get-billing-usage-summary-for-a-user$/);
  assert.ok(personal.access.some(row => row.descriptionKey === 'connections.githubPersonalCoverage'));
  assert.ok(personal.metrics.some(row => row.key === 'github.daily_metered_cost'));
  assert.ok(personal.metrics.some(row => row.key === 'github.daily_ai_credit_cost'));
  assert.ok(personal.metrics.every(row => row.sourceDocsUrl?.endsWith('-for-a-user')));

  const organization = await loadProviderConnectionPreview(f.db, 'github', 'organization');
  assert.ok(organization?.metrics.some(row => row.key === 'github.hard_budget'));
  assert.ok(organization.capabilities.some(row => row.id === 'quotas'));
  assert.match(organization.docsUrl ?? '', /-for-an-organization$/);
});

test('Vercel team preview uses directly billed team access requirements', async () => {
  using f = fixture();
  const team = await loadProviderConnectionPreview(f.db, 'vercel', 'team');
  assert.ok(team);
  assert.deepEqual(team.access.map(rule => rule.descriptionKey), ['connectionPreview.vercelTeam']);
  for (const id of ['billing', 'usage', 'resources', 'historicalUsage', 'nativeFocus']) {
    assert.deepEqual(team.capabilities.find(row => row.id === id),
      {id, state: 'supported', level: 'experimental', checkedOn: null});
  }
  assert.ok(team.metrics.some(row => row.key === 'vercel.daily_billed_cost' && row.grain === 'daily'));
  const organization = await loadProviderConnectionPreview(f.db, 'vercel', 'organization');
  assert.deepEqual(organization?.access.map(rule => rule.descriptionKey), ['connectionPreview.vercelOrganization']);
  assert.deepEqual(findProviderContract('vercel')?.accessRequirements?.map(rule =>[rule.connectionMethodId,rule.descriptionKey]), [
    ['api_token','connectionPreview.vercelOrganization'],['team','connectionPreview.vercelTeam']
  ]);
});

test('published structured access conditions have known capability and translation keys and dated HTTPS sources', () => {
  const reviewed = [];
  for (const {id} of providerCatalog) {
    const contract = findProviderContract(id)!;
    const requirements = contract.accessRequirements ?? [];
    if (requirements.length) reviewed.push(id);
    for (const rule of requirements) {
      assert.ok(isPlainMessageKey(rule.descriptionKey),`${id}: ${rule.descriptionKey}`);
      assert.equal(new URL(rule.docsUrl).protocol,'https:');
      assert.equal(new Date(rule.reviewedOn).toISOString().slice(0,10),rule.reviewedOn);
      assert.ok(rule.capabilities.length);
      for (const key of rule.capabilities) assert.equal(contract.capabilities[key],'supported',`${id}/${key}`);
    }
  }
  assert.ok(['anthropic','cloudflare','vercel'].every(id=>reviewed.includes(id)));
});
