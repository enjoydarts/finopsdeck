import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, digestToken, isToken } from '../../../packages/core/src/security.ts';
import { workspaceInvitationFixture } from './workspace-invitation-fixture.ts';
import {
  activateWorkspaceInvitation, consumeInviteChallenge, createInviteChallenge, createWorkspaceInvitation,
  listWorkspaceInvitations, listWorkspaceMembers, revokeWorkspaceInvitation, workspaceInvitationCleanup
} from '../src/lib/server/workspace-invitations.ts';

const owner = 'bootstrap-owner';
const origin = 'https://example.test';
const options = async (member: { id: string; displayName: string }) => ({ challenge: createToken(), member });
const credential = { id: 'test-credential', publicKey: 'fixture-public-key', counter: 0 };
const session = () => ({ hash: createToken(), expiresAt: Date.now() + 60_000, locale: 'fr' as const });

async function issue(db: D1Database, displayName = ' 操作担当 ') {
  const result = await createWorkspaceInvitation(db, owner, displayName, 'admin');
  assert.equal(result.status, 'created');
  return result.code;
}

async function ceremony(db: D1Database, code: string) {
  const browser = createToken();
  assert.ok(await createInviteChallenge(db, code, origin, browser, options));
  const pending = await consumeInviteChallenge(db, browser, origin);
  assert.ok(pending);
  return pending;
}

test('issuance reserves a pending member, lists only permitted fields, and records a secret-free audit', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const code = await issue(db);
  assert.ok(isToken(code));
  const [invite] = await listWorkspaceInvitations(db, owner);
  const { id, expiresAt } = invite;
  assert.ok(isToken(id) && id !== code);
  assert.deepEqual({ ...invite }, { id, displayName: '操作担当', role: 'admin', expiresAt });
  assert.ok(expiresAt > Date.now() + 86_390_000 && expiresAt <= Date.now() + 86_400_000);
  const row = sql.prepare('SELECT * FROM workspace_invitations').get()!;
  assert.equal(row.code_hash, await digestToken(code));
  assert.ok(!Object.values(row).includes(code));
  const [audit] = sql.prepare('SELECT * FROM workspace_audit_events').all();
  assert.equal(audit.actor_id, owner);
  assert.equal(audit.target_id, id);
  assert.equal(audit.action, 'invitation.created');
  assert.equal(audit.outcome, 'success');
  assert.equal(audit.target_name, '操作担当');
  assert.ok(![code, row.code_hash].some(value => Object.values(audit).includes(value)));
  assert.deepEqual((await listWorkspaceMembers(db, owner)).map(member => ({ ...member })), [
    { id: owner, displayName: null, role: 'owner', status: 'active' }
  ]);
});

test('only active owners can read, issue and revoke, and malformed names and roles reserve no seats', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  for (const [name, role] of [['A', 'owner'], ['  ', 'viewer'], ['a'.repeat(81), 'admin'], ['A\nB', 'viewer']]) {
    assert.equal((await createWorkspaceInvitation(db, owner, name, role)).status, 'invalid');
  }
  assert.equal((await createWorkspaceInvitation(db, 'missing', 'Alice', 'admin')).status, 'forbidden');
  const code = await issue(db);
  const [{ id }] = await listWorkspaceInvitations(db, owner);
  const custodian = createToken();
  sql.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
    VALUES (?,'owner','active','en','UTC','USD','2026-12-02')`).run(custodian);
  sql.prepare('UPDATE workspace_installation_authority SET owner_id=? WHERE id=1').run(custodian);
  for (const [role, status] of [['admin', 'active'], ['viewer', 'active'], ['owner', 'suspended']]) {
    sql.prepare('UPDATE workspace_members SET role=?,status=? WHERE id=?').run(role, status, owner);
    assert.deepEqual(await listWorkspaceInvitations(db, owner), []);
    assert.deepEqual(await listWorkspaceMembers(db, owner), []);
    assert.equal(await revokeWorkspaceInvitation(db, owner, id), false);
    assert.equal((await createWorkspaceInvitation(db, owner, 'A', 'viewer')).status, 'forbidden');
  }
  sql.prepare("UPDATE workspace_members SET role='owner',status='active' WHERE id=?").run(owner);
  assert.equal(await revokeWorkspaceInvitation(db, owner, id), true);
  assert.equal(await revokeWorkspaceInvitation(db, owner, id), false);
  assert.equal(await createInviteChallenge(db, code, origin, createToken(), options), null);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_members').get()?.n, 2);
  assert.deepEqual(sql.prepare('SELECT action FROM workspace_audit_events ORDER BY created_at,action').all().map(r => r.action),
    ['invitation.created', 'invitation.revoked']);
});

test('simultaneous issuance reserves at most twenty live invites and fifty team seats', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const create = () => createWorkspaceInvitation(db, owner, 'A', 'viewer');
  const results = await Promise.all(Array.from({ length: 24 }, create));
  assert.equal(results.filter(r => r.status === 'created').length, 20);
  assert.equal(results.filter(r => r.status === 'limit').length, 4);
  sql.exec("UPDATE workspace_invitations SET expires_at=0");
  sql.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<48)
    INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
    SELECT 'existing-'||n,'viewer','suspended','en','UTC','USD','2026-01-01' FROM seq`);
  assert.equal((await create()).status, 'created');
  assert.equal((await create()).status, 'limit');
  assert.equal((await listWorkspaceInvitations(db, owner)).length, 1);
  const members = await listWorkspaceMembers(db, owner);
  assert.equal(members.length, 49);
  assert.equal(members[0].id, owner);
});

test('a ceremony binds code, browser, origin and member; verification consumes the challenge once', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const code = await issue(db);
  const browser = createToken();
  assert.equal(await createInviteChallenge(db, createToken(), origin, browser, options), null);
  assert.equal(await createInviteChallenge(db, code, 'https://other.test', browser, options), null);
  const created = await createInviteChallenge(db, code, origin, browser, options);
  assert.ok(created && isToken(created.member.id));
  assert.equal(created.member.displayName, '操作担当');
  assert.equal(await consumeInviteChallenge(db, createToken(), origin), null);
  assert.equal(await consumeInviteChallenge(db, browser, 'https://other.test'), null);
  const pending = await consumeInviteChallenge(db, browser, origin);
  const [{ id }] = await listWorkspaceInvitations(db, owner);
  assert.deepEqual({ ...pending }, { inviteId: id, memberId: created.member.id, challenge: created.challenge });
  assert.equal(await consumeInviteChallenge(db, browser, origin), null);
  assert.equal(await createInviteChallenge(db, code, origin, browser, async member => {
    await revokeWorkspaceInvitation(db, owner, id);
    return options(member);
  }), null);
});

test('activation rechecks the invitation, pending identity and canonical origin, and concurrent redemption wins once', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const code = await issue(db);
  const pending = await ceremony(db, code);
  const other = await ceremony(db, await issue(db, 'Other'));
  assert.equal(await activateWorkspaceInvitation(db, { ...pending, memberId: other.memberId }, origin, credential, session()), false);
  assert.equal(await activateWorkspaceInvitation(db, pending, 'https://other.test', credential, session()), false);
  sql.prepare("UPDATE workspace_members SET status='suspended' WHERE id=?").run(pending.memberId);
  assert.equal(await activateWorkspaceInvitation(db, pending, origin, credential, session()), false);
  sql.prepare("UPDATE workspace_members SET status='pending' WHERE id=?").run(pending.memberId);
  const sessions = [session(), session()];
  const outcome = await Promise.all(sessions.map(value => activateWorkspaceInvitation(db, pending, origin, credential, value)));
  assert.deepEqual(outcome.sort(), [false, true]);
  assert.equal(await activateWorkspaceInvitation(db, other, origin, credential, session()), false);
  assert.equal((await listWorkspaceInvitations(db, owner)).length, 1);
  assert.equal(await createInviteChallenge(db, code, origin, createToken(), options), null);
  assert.equal(await revokeWorkspaceInvitation(db, owner, pending.inviteId), false);
  assert.equal(sql.prepare('SELECT member_id FROM workspace_member_sessions').get()?.member_id, pending.memberId);
  assert.equal(sql.prepare('SELECT member_id FROM workspace_member_passkeys').get()?.member_id, pending.memberId);
  const preferences = sql.prepare('SELECT locale,time_zone,display_currency,theme FROM workspace_members WHERE id=?').get(pending.memberId);
  assert.deepEqual({ ...preferences }, { locale: 'fr', time_zone: 'Asia/Tokyo', display_currency: 'JPY', theme: 'system' });
  const [audit] = sql.prepare("SELECT * FROM workspace_audit_events WHERE action='invitation.redeemed'").all();
  assert.equal(audit.actor_id, pending.memberId);
  assert.equal(audit.target_id, pending.inviteId);
  assert.equal(audit.target_name, '操作担当');
  const privateValues = [code, await digestToken(code), pending.challenge, credential.id, credential.publicKey, ...sessions.map(s => s.hash)];
  assert.ok(privateValues.every(value => !Object.values(audit).includes(value)));
  assert.deepEqual((await listWorkspaceMembers(db, owner)).map(r => [r.role, r.status]), [['owner','active'],['admin','active']]);
});

test('revocation and expiry cancel in-flight activation, and housekeeping removes expired reservations and aged audit rows', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const pending = await ceremony(db, await issue(db));
  assert.ok(await revokeWorkspaceInvitation(db, owner, pending.inviteId));
  assert.equal(await activateWorkspaceInvitation(db, pending, origin, credential, session()), false);
  const code = await issue(db);
  const expired = await ceremony(db, code);
  const browser = createToken();
  assert.ok(await createInviteChallenge(db, code, origin, browser, options));
  sql.prepare('UPDATE workspace_invitations SET expires_at=0 WHERE id=?').run(expired.inviteId);
  assert.equal(await consumeInviteChallenge(db, browser, origin), null);
  assert.equal(await activateWorkspaceInvitation(db, expired, origin, credential, session()), false);
  assert.equal(await createInviteChallenge(db, code, origin, createToken(), options), null);
  assert.deepEqual(await listWorkspaceInvitations(db, owner), []);
  sql.prepare("UPDATE workspace_audit_events SET created_at=0 WHERE action='invitation.revoked'").run();
  await db.batch(workspaceInvitationCleanup(db, Date.now()));
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_members').get()?.n, 1);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_invitations').get()?.n, 0);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_audit_events').get()?.n, 2);
});

test('credential collisions are rejected and a late database failure rolls back every activation write', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const pending = await ceremony(db, await issue(db));
  sql.exec(`INSERT INTO passkey_accounts VALUES (1,'owner-handle');
    INSERT INTO passkeys VALUES ('test-credential',1,'https://example.test','old-key',0,'owner key',0)`);
  assert.equal(await activateWorkspaceInvitation(db, pending, origin, credential, session()), false);
  sql.exec(`DELETE FROM passkeys;
    CREATE TRIGGER fail_audit BEFORE INSERT ON workspace_audit_events
    WHEN NEW.action='invitation.redeemed' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;`);
  await assert.rejects(activateWorkspaceInvitation(db, pending, origin, credential, session()), /audit unavailable/);
  assert.equal(sql.prepare('SELECT status FROM workspace_members WHERE id=?').get(pending.memberId)?.status, 'pending');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_member_passkeys').get()?.n, 0);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_member_sessions').get()?.n, 0);
  assert.equal((await listWorkspaceInvitations(db, owner)).length, 1);
  sql.exec('DROP TRIGGER fail_audit');
  assert.ok(await activateWorkspaceInvitation(db, pending, origin, credential, session()));
  sql.exec("INSERT OR IGNORE INTO passkeys VALUES ('test-credential',1,'https://example.test','bad-key',0,'owner key',0)");
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM passkeys').get()?.n, 0);
});

test('starting a new ceremony displaces the previous binding and the new challenge independently expires', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const code = await issue(db);
  const first = createToken();
  const second = createToken();
  assert.ok(await createInviteChallenge(db, code, origin, first, options));
  assert.ok(await createInviteChallenge(db, code, origin, second, options));
  assert.equal(await consumeInviteChallenge(db, first, origin), null);
  const row = sql.prepare('SELECT * FROM workspace_invite_challenges').get()!;
  assert.equal(row.binding_hash, await digestToken(second));
  assert.ok(!Object.values(row).includes(second));
  assert.ok(Number(row.expires_at) <= Date.now() + 300_000);
  sql.exec('UPDATE workspace_invite_challenges SET expires_at=0');
  assert.equal(await consumeInviteChallenge(db, second, origin), null);
  await db.batch(workspaceInvitationCleanup(db, Date.now()));
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_invite_challenges').get()?.n, 0);
  assert.equal((await listWorkspaceInvitations(db, owner)).length, 1);
});

test('audit failures roll back creation and revocation, and the next request can retry', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const failAudit = () => sql.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON workspace_audit_events
    BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;`);
  failAudit();
  await assert.rejects(issue(db), /audit unavailable/);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_members').get()?.n, 1);
  assert.deepEqual(await listWorkspaceInvitations(db, owner), []);
  sql.exec('DROP TRIGGER fail_audit');
  const code = await issue(db);
  const [{ id }] = await listWorkspaceInvitations(db, owner);
  failAudit();
  await assert.rejects(revokeWorkspaceInvitation(db, owner, id), /audit unavailable/);
  sql.exec('DROP TRIGGER fail_audit');
  assert.ok(await createInviteChallenge(db, code, origin, createToken(), options));
  assert.equal(await revokeWorkspaceInvitation(db, owner, id), true);
});

test('maintenance expires at most twenty audit records per run and preserves enrolled members', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = workspaceInvitationFixture(sql);
  const pending = await ceremony(db, await issue(db));
  assert.ok(await activateWorkspaceInvitation(db, pending, origin, credential, session()));
  const now = Date.now();
  sql.prepare('UPDATE workspace_invitations SET expires_at=?').run(now);
  sql.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<24)
    INSERT INTO workspace_audit_events(id,actor_id,action,target_id,outcome,created_at)
    SELECT 'old-'||n,'owner','invitation.created','old-invite-'||n,'success',0 FROM seq`);
  await db.batch(workspaceInvitationCleanup(db, now));
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_audit_events WHERE created_at=0').get()?.n, 4);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_audit_events WHERE created_at>0').get()?.n, 2);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_invitations').get()?.n, 0);
  assert.equal(sql.prepare('SELECT status FROM workspace_members WHERE id=?').get(pending.memberId)?.status, 'active');
  assert.equal(sql.prepare('SELECT member_id FROM workspace_member_passkeys').get()?.member_id, pending.memberId);
});
