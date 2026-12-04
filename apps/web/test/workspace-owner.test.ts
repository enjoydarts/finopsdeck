import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { Cookies } from '@sveltejs/kit';
import { createToken, digestToken } from '../../../packages/core/src/security.ts';
import * as auth from '../src/lib/server/auth.ts';

const { bootstrapMemberId, deleteSession, findWorkspaceSession } = auth;

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const bootstrapMigration = '0095_workspace_owner.sql';

function applyMigrations(sql: DatabaseSync, beforeBootstrap = false) {
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    if (beforeBootstrap && name >= bootstrapMigration) break;
    sql.exec(readFileSync(new URL(name,migrations), 'utf8'));
  }
}

function binding(sql: DatabaseSync): D1Database {
  const prepare = (source: string, args: SQLInputValue[] = []) => ({
    bind: (...values: SQLInputValue[]) => prepare(source, values),
    first: async () => sql.prepare(source).get(...args) ?? null,
    run: async () => ({ meta: { changes: Number(sql.prepare(source).run(...args).changes) } })
  });
  return { prepare,batch:(statements: ReturnType<typeof prepare>[])=>Promise.all(statements.map(statement=>statement.run())) } as unknown as D1Database;
}

function admin(sql: DatabaseSync, accessHash = 'synthetic-password-hash') {
  sql.prepare(`INSERT INTO admin(id,access_hash,canonical_origin,locale,time_zone,display_currency,created_at)
    VALUES (1,?,'https://example.test','ja','Asia/Tokyo','JPY','2026-11-30T12:00:00.000Z')`).run(accessHash);
}

test('the additive workspace migration preserves old sessions, passkey identity and preferences', async () => {
  using sql = new DatabaseSync(':memory:');
  applyMigrations(sql, true);
  admin(sql);
  const session = createToken();
  const hash = await digestToken(session);
  sql.prepare('INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES (?,1,?)').run(hash,Date.now()+60_000);
  sql.exec(`INSERT INTO passkey_accounts VALUES (1,'fixture-user-handle');
    INSERT INTO passkeys VALUES ('fixture-key',1,'https://example.test','synthetic-public-key',12,'Test passkey',10);`);
  const previousSession = sql.prepare('SELECT * FROM sessions').get();
  const previousPasskey = sql.prepare(`SELECT p.*,a.user_handle FROM passkeys p JOIN passkey_accounts a USING (admin_id)`).get();
  sql.exec(readFileSync(new URL(bootstrapMigration,migrations),'utf8'));
  sql.exec(readFileSync(new URL('0096_workspace_member_sessions.sql',migrations),'utf8'));
  sql.exec(readFileSync(new URL('0097_workspace_member_theme.sql',migrations),'utf8'));
  const db = binding(sql);
  assert.deepEqual({...await findWorkspaceSession(db,session)}, {
    id:bootstrapMemberId,role:'owner',locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'JPY',theme:null
  });
  assert.deepEqual(sql.prepare('SELECT * FROM sessions').get(),previousSession);
  assert.deepEqual(sql.prepare(`SELECT p.*,a.user_handle FROM passkeys p JOIN passkey_accounts a USING (admin_id)`).get(),previousPasskey);

  sql.exec(`UPDATE workspace_members SET theme='dark' WHERE id='bootstrap-owner';
    UPDATE admin SET locale='en',time_zone='UTC',display_currency='USD' WHERE id=1`);
  assert.deepEqual({...await findWorkspaceSession(db,session)}, {
    id:bootstrapMemberId,role:'owner',locale:'en',timeZone:'UTC',displayCurrency:'USD',theme:'dark'
  });
  sql.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').run(Date.now()-1,hash);
  assert.equal(await findWorkspaceSession(db,session),null);
  assert.equal(await findWorkspaceSession(db,'invalid-token'),null);
});

test('access-key login follows current installation authority and rejects a previously checked key after transfer', async () => {
  using sql = new DatabaseSync(':memory:');
  applyMigrations(sql);
  const db = binding(sql);
  let saved: string | undefined;
  const cookies = {set: (_name: string,value: string) => { saved=value; }, get: () => saved,
    delete: () => { saved=undefined; }} as unknown as Cookies;
  const bootstrapKey = createToken();
  const bootstrapHash = await digestToken(bootstrapKey);
  assert.equal(await auth.readInstallationAccessKey(db,bootstrapKey),null);
  assert.equal(saved,undefined);
  admin(sql,bootstrapHash);
  const original = await auth.readInstallationAccessKey(db,bootstrapKey);
  assert.deepEqual(original && {...original},{ownerId:bootstrapMemberId,accessHash:bootstrapHash,generation:0});
  assert.ok(original);
  assert.equal(await auth.startAccessKeySession(db,cookies,true,original),true);
  assert.equal((await findWorkspaceSession(db,saved))?.id,bootstrapMemberId);
  const previousSession = saved;
  const nextOwner = createToken();
  const newKey = createToken();
  sql.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
    VALUES (?,'owner','active','en','UTC','USD','2026-12-02')`).run(nextOwner);
  sql.prepare(`UPDATE workspace_installation_authority SET owner_id=?,access_hash=?,generation=generation+1 WHERE id=1`)
    .run(nextOwner,await digestToken(newKey));
  const staleHash = await digestToken(createToken());
  const oldWorkerWrite = sql.prepare('INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES (?,1,?)')
    .run(staleHash,Date.now()+60_000);
  assert.equal(oldWorkerWrite.changes,0,'an old Worker cannot create a legacy session after handoff');
  assert.equal(await auth.readInstallationAccessKey(db,bootstrapKey),null);
  assert.equal(await auth.startAccessKeySession(db,cookies,true,original),false);
  assert.equal(saved,previousSession);
  const current = await auth.readInstallationAccessKey(db,newKey);
  assert.ok(current);
  assert.equal(await auth.startAccessKeySession(db,cookies,true,current),true);
  assert.equal((await findWorkspaceSession(db,saved))?.id,nextOwner);
  assert.equal((await findWorkspaceSession(db,saved))?.locale,'en');
  await deleteSession(db,cookies,true);
  assert.equal(saved,undefined);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM workspace_member_sessions').get()?.count,0);
});
