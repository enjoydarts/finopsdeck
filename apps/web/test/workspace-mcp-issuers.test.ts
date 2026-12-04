import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createToken } from '../../../packages/core/src/security.ts';
import { workspaceInvitationFixture } from './workspace-invitation-fixture.ts';
import { applyWorkspaceMemberChange } from '../src/lib/server/workspace-member-administration.ts';
import {
  mcpIssuerEpoch, saveMcpConsent, consumeMcpConsent, expireMcpConsents
} from '../src/lib/server/workspace-mcp-issuers.ts';

const bootstrap = 'bootstrap-owner';
const owner = createToken();
const bootstrapSession = 'bootstrap-session-hash';
const memberSession = 'member-session-hash';
const handle = 'consent-handle-hash';

function fixture(sql: DatabaseSync) {
  const db = workspaceInvitationFixture(sql);
  sql.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
    VALUES (?,'owner','active','en','UTC','USD','2026-12-01')`).run(owner);
  sql.prepare('INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES (?,1,?)').run(bootstrapSession, Date.now()+60_000);
  sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(memberSession, owner, Date.now()+60_000);
  return db;
}

function upgrade(sql: DatabaseSync, oldOwnerStatus: 'active' | 'suspended') {
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql') && name < '0100').sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  sql.exec(`INSERT INTO admin(id,access_hash,canonical_origin,locale,time_zone,display_currency,created_at)
    VALUES (1,'existing','https://example.test','en','UTC','USD','2026-12-01')`);
  sql.prepare('UPDATE workspace_members SET status=? WHERE id=?').run(oldOwnerStatus,bootstrap);
  sql.exec(readFileSync(new URL('0100_workspace_mcp_issuers.sql',migrations),'utf8'));
}

test('upgrading an existing owner starts at epoch zero and counts each loss of active ownership once', () => {
  using sql = new DatabaseSync(':memory:');
  upgrade(sql,'active');
  const epoch = () => sql.prepare('SELECT mcp_grant_epoch FROM workspace_members WHERE id=?').get(bootstrap)?.mcp_grant_epoch;
  assert.equal(epoch(), 0);
  sql.exec("UPDATE workspace_members SET role='owner',display_name='Renamed'");
  assert.equal(epoch(), 0);
  sql.exec("UPDATE workspace_members SET role='admin',status='suspended'");
  assert.equal(epoch(), 1);
  sql.exec("UPDATE workspace_members SET role='viewer'; UPDATE workspace_members SET role='owner'; UPDATE workspace_members SET status='active'");
  assert.equal(epoch(), 1);
  sql.exec("UPDATE workspace_members SET status='suspended'; UPDATE workspace_members SET status='active'");
  assert.equal(epoch(), 2);
});

test('restoring a bootstrap owner suspended before the upgrade cannot revive legacy epoch-zero grants', () => {
  using sql = new DatabaseSync(':memory:');
  upgrade(sql,'suspended');
  sql.prepare("UPDATE workspace_members SET status='active' WHERE id=?").run(bootstrap);
  assert.equal(sql.prepare('SELECT mcp_grant_epoch FROM workspace_members WHERE id=?').get(bootstrap)?.mcp_grant_epoch,1);
});

test('issuer lookup and consent follow the committed membership epoch through loss and restoration of ownership', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  assert.equal(await mcpIssuerEpoch(db, 'admin'), null);
  assert.equal(await mcpIssuerEpoch(db, owner), 0);
  assert.equal(await saveMcpConsent(db, owner, memberSession, handle), true);
  const suspend = { memberId:owner, action:'suspend', role:null, expectedRole:'owner', expectedStatus:'active' } as const;
  sql.exec("CREATE TRIGGER fail_suspend BEFORE DELETE ON workspace_member_sessions BEGIN SELECT RAISE(ABORT,'rollback'); END");
  await assert.rejects(applyWorkspaceMemberChange(db, bootstrap, bootstrapSession, suspend), /rollback/);
  assert.equal(await mcpIssuerEpoch(db, owner), 0);
  sql.exec('DROP TRIGGER fail_suspend');
  const demote = { ...suspend, action:'role', role:'admin' } as const;
  assert.equal(await applyWorkspaceMemberChange(db, bootstrap, bootstrapSession, demote), true);
  assert.equal(await mcpIssuerEpoch(db, owner), null);
  assert.equal(await saveMcpConsent(db, owner, memberSession, 'other'), false);
  assert.equal(await mcpIssuerEpoch(db, bootstrap), 0);
  assert.equal(await applyWorkspaceMemberChange(db, bootstrap, bootstrapSession, { ...demote, role:'owner', expectedRole:'admin' }), true);
  assert.equal(await mcpIssuerEpoch(db, owner), 1);
  assert.equal(await consumeMcpConsent(db, owner, memberSession, handle), null);
  assert.equal(await saveMcpConsent(db, owner, memberSession, handle), true);
  assert.equal(await consumeMcpConsent(db, owner, memberSession, handle), 1);
});

test('separate tabs retain their own consent and each can only be consumed by the issuing owner and session', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const secondSession = 'second-session-hash';
  sql.prepare('INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES (?,1,?)').run(secondSession, Date.now()+60_000);
  const earliestExpiry = Date.now()+300_000;
  assert.equal(await saveMcpConsent(db, bootstrap, bootstrapSession, 'old-handle'), true);
  assert.equal(await saveMcpConsent(db, bootstrap, bootstrapSession, handle), true);
  const expiresAt = Number(sql.prepare('SELECT expires_at FROM workspace_mcp_consents WHERE session_hash=?').get(bootstrapSession)?.expires_at);
  assert.ok(earliestExpiry <= expiresAt && expiresAt <= Date.now()+300_000);
  assert.equal(await saveMcpConsent(db, owner, bootstrapSession, handle), false);
  assert.equal(await saveMcpConsent(db, bootstrap, memberSession, handle), false);
  assert.equal(await consumeMcpConsent(db, owner, memberSession, handle), null);
  assert.equal(await consumeMcpConsent(db, owner, bootstrapSession, handle), null);
  assert.equal(await consumeMcpConsent(db, bootstrap, secondSession, handle), null);
  assert.equal(await consumeMcpConsent(db, bootstrap, bootstrapSession, 'old-handle'), 0);
  assert.equal(await consumeMcpConsent(db, bootstrap, bootstrapSession, 'old-handle'), null);
  assert.equal(await consumeMcpConsent(db, bootstrap, bootstrapSession, handle), 0);
  assert.equal(await consumeMcpConsent(db, bootstrap, bootstrapSession, handle), null);
});

test('a browser session retains the new consent and at most seven previous consents', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  for (let index=0; index<10; index++) {
    assert.equal(await saveMcpConsent(db,bootstrap,bootstrapSession,'handle-'+index),true);
  }
  assert.equal(sql.prepare('SELECT COUNT(*) AS total FROM workspace_mcp_consents').get()?.total,8);
  assert.equal(await consumeMcpConsent(db,bootstrap,bootstrapSession,'handle-9'),0);
});

test('consent cannot outlive the owner session or its five-minute deadline', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  assert.equal(await saveMcpConsent(db, owner, memberSession, handle), true);
  sql.exec('UPDATE workspace_member_sessions SET expires_at=0');
  assert.equal(await saveMcpConsent(db, owner, memberSession, handle), false);
  assert.equal(await consumeMcpConsent(db, owner, memberSession, handle), null);
  assert.equal(await saveMcpConsent(db, bootstrap, bootstrapSession, handle), true);
  sql.exec('UPDATE workspace_mcp_consents SET expires_at=0');
  assert.equal(await consumeMcpConsent(db, bootstrap, bootstrapSession, handle), null);
  assert.equal(await saveMcpConsent(db, bootstrap, bootstrapSession, handle), true);
  sql.exec('DELETE FROM sessions');
  assert.equal(await consumeMcpConsent(db, bootstrap, bootstrapSession, handle), null);
});

test('cleanup removes the oldest twenty expired consents per batch and preserves later sessions', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const insert = sql.prepare(`INSERT INTO workspace_mcp_consents(session_hash,actor_id,handle_hash,mcp_grant_epoch,expires_at)
    VALUES (?,?,?,0,?)`);
  for (let i=1; i<=22; i++) insert.run(String(i), owner, handle, i);
  insert.run('1', owner, 'unexpired-sibling', 23);
  const remaining = () => sql.prepare('SELECT expires_at FROM workspace_mcp_consents ORDER BY expires_at').all().map(row => row.expires_at);
  await expireMcpConsents(db, 21).run();
  assert.deepEqual(remaining(), [21,22,23]);
  await expireMcpConsents(db, 21).run();
  assert.deepEqual(remaining(), [22,23]);
});
