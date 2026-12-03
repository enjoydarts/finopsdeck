import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage } from '../../../packages/plugin-sdk/src/types.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { vercelTeamScopeChangeWrites } from '../src/lib/server/vercel-billing-coverage.ts';

test('verified Vercel payer changes mark exactly one Pacific day under the active lease', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0074_vercel_team_payer_changes']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  }
  const DB = {prepare(query: string) {
    return {bind(...args: SQLInputValue[]) {return {run:() => sql.prepare(query).run(...args)};}};
  }} as unknown as D1Database;
  const observedAt = '2026-11-03T00:00:00.000Z';
  const teamResourceId = 'team/team_fixture';
  // The Pacific fall-back day has 25 hours.
  const periodStart = '2026-11-01T07:00:00.000Z';
  const periodEnd = '2026-11-02T08:00:00.000Z';
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES ('c','vercel','Team','connected',?,0,'lease')`).run(observedAt);
  const error = 'vercel_organization_billed' as const;
  const page: CollectionPage = {observations:[],error,sources:[{id:'vercel_team_billing',status:'unavailable',error}],
    teamBillingScopeChange:{teamResourceId,periodStart,periodEnd,observedAt}};
  const job = {connectionId:'c',generation:0,leaseToken:'lease',observedAt};
  const record = () => sql.prepare(`SELECT scope,resource_id,billing_account_key,charge_period_start,charge_period_end,
    billed_cost,reported_cost,observed_at,mapping_version FROM cost_records`).all().map(Object.values);
  async function write(candidate: CollectionPage, lease = job) {
    for (const statement of await vercelTeamScopeChangeWrites(DB,lease,candidate)) await statement.run();
  }
  await write({...page,teamBillingScopeChange:{...page.teamBillingScopeChange!,periodStart:'2026-11-01T08:00:00.000Z'}});
  await write({...page,sources:[{id:'vercel_team_billing',status:'unavailable',error:'upstream_error'}]});
  await write(page,{...job,generation:1});
  assert.deepEqual(record(),[]);
  await write(page);
  await write({...page,teamBillingScopeChange:{...page.teamBillingScopeChange!,observedAt:'2026-11-02T09:00:00.000Z'}});
  assert.deepEqual(record(),[['account',teamResourceId,await accountKey('vercel',teamResourceId),periodStart,periodEnd,
    null,null,observedAt,'vercel/team-payer-change']]);
});
