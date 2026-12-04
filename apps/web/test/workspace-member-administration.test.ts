import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createToken } from '../../../packages/core/src/security.ts';
import { workspaceInvitationFixture } from './workspace-invitation-fixture.ts';
import { createWorkspaceInvitation, listWorkspaceInvitations, revokeWorkspaceInvitation, workspaceInvitationCleanup } from '../src/lib/server/workspace-invitations.ts';
import {
  parseWorkspaceMemberChange, applyWorkspaceMemberChange, listWorkspaceAudit, type MemberChange
} from '../src/lib/server/workspace-member-administration.ts';

const bootstrap = 'bootstrap-owner';
const target = createToken();
const bootstrapSession = createToken();
const memberSession = createToken();
const promote: MemberChange = { memberId: target, action: 'role', role: 'owner', expectedRole: 'viewer', expectedStatus: 'active' };
const suspend: MemberChange = { ...promote, action: 'suspend', role: null };
const resume: MemberChange = { ...suspend, action: 'resume', expectedStatus: 'suspended' };

function fixture(sql: DatabaseSync) {
  const db = workspaceInvitationFixture(sql);
  sql.prepare('INSERT INTO sessions(token_hash, admin_id, expires_at) VALUES (?,1,?)').run(bootstrapSession, Date.now()+60_000);
  sql.prepare(`INSERT INTO workspace_members(id,display_name,role,status,locale,time_zone,display_currency,created_at)
    VALUES (?,'Analyst','viewer','active','en','UTC','USD','2026-12-01')`).run(target);
  sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(memberSession, target, Date.now()+60_000);
  return db;
}

test('change parsing restricts transitions to a distinct valid role or the opposite status on an enrolled member', () => {
  for (const change of [promote, suspend, resume]) assert.deepEqual(parseWorkspaceMemberChange(change), change);
  assert.deepEqual(parseWorkspaceMemberChange({ ...suspend, role: undefined }), suspend);
  assert.deepEqual(parseWorkspaceMemberChange({...suspend,memberId:bootstrap,expectedRole:'owner'}),
    {...suspend,memberId:bootstrap,expectedRole:'owner'});
  for (const overrides of [
    {memberId: 'missing'}, {action: 'delete'}, {role: 'root'}, {role: 'viewer'},
    {expectedRole: 'root'}, {expectedStatus: 'pending'}, {expectedStatus: 'suspended'}, {action: 'suspend'},
    {action: 'resume', role: null}
  ]) assert.equal(parseWorkspaceMemberChange({ ...promote, ...overrides }), null);
  assert.equal(parseWorkspaceMemberChange({ ...suspend, expectedStatus: 'suspended' }), null);
});

test('only a live session belonging to the current active owner can change the exact candidate snapshot', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const apply = (actor: string, hash: string, change: MemberChange = promote) => applyWorkspaceMemberChange(db, actor, hash, change);
  assert.equal(await apply(bootstrap, memberSession), false);
  assert.equal(await apply(target, memberSession), false);
  assert.equal(await apply(bootstrap, bootstrapSession, { ...promote, expectedRole: 'admin' }), false);
  assert.equal(await apply(bootstrap, bootstrapSession, { ...suspend, memberId: bootstrap, expectedRole: 'owner' }), false);
  const currentOwner = createToken();
  sql.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
    VALUES (?,'owner','active','en','UTC','USD','2026-12-02')`).run(currentOwner);
  sql.prepare('UPDATE workspace_installation_authority SET owner_id=? WHERE id=1').run(currentOwner);
  sql.prepare("UPDATE workspace_members SET status='suspended' WHERE id=?").run(bootstrap);
  assert.equal(await apply(bootstrap, bootstrapSession), false);
  sql.prepare("UPDATE workspace_members SET status='active' WHERE id=?").run(bootstrap);
  sql.exec('UPDATE sessions SET expires_at=0');
  assert.equal(await apply(bootstrap, bootstrapSession), false);
  assert.deepEqual((await listWorkspaceAudit(db, bootstrap, null)).events, []);
  sql.prepare('UPDATE sessions SET expires_at=?').run(Date.now()+60_000);
  assert.equal(await apply(bootstrap, bootstrapSession), true);
  assert.equal(await apply(target, bootstrapSession, { ...suspend, expectedRole: 'owner' }), false);
  assert.equal(await apply(target, memberSession, { ...promote, expectedRole: 'owner', role:'admin' }), true);
  assert.equal(sql.prepare('SELECT role FROM workspace_members WHERE id=?').get(target)?.role, 'admin');
  const events = (await listWorkspaceAudit(db, bootstrap, null)).events;
  const own = events.find(event => event.actorId === target);
  assert.ok(own);
  assert.deepEqual({ ...own }, {
    id: own.id, actorId: target, actorName: 'Analyst', action: 'member.role_changed', targetId: target, targetName: 'Analyst',
    outcome: 'success', beforeRole: 'owner', afterRole: 'admin', beforeStatus: 'active', afterStatus: 'active', createdAt: own.createdAt
  });
  assert.equal(events.length, 2);
});

test('only one competing snapshot wins, and resuming membership cannot revive any revoked browser session', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(createToken(), target, Date.now()+60_000);
  const apply = (change: MemberChange) => applyWorkspaceMemberChange(db, bootstrap, bootstrapSession, change);
  assert.deepEqual((await Promise.all([apply(suspend), apply(promote)])).sort(), [false,true]);
  assert.equal(sql.prepare('SELECT status FROM workspace_members WHERE id=?').get(target)?.status, 'suspended');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_member_sessions').get()?.n,0);
  assert.equal(await apply(resume), true);
  assert.equal(sql.prepare('SELECT status FROM workspace_members WHERE id=?').get(target)?.status, 'active');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_member_sessions').get()?.n,0);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM sessions').get()?.n,1);
  const {events} = await listWorkspaceAudit(db,bootstrap,null);
  assert.deepEqual(events.map(e=>[e.action,e.beforeRole,e.afterRole,e.beforeStatus,e.afterStatus]).sort(), [
    ['member.resumed','viewer','viewer','suspended','active'],['member.suspended','viewer','viewer','active','suspended']
  ]);
});

test('even the final owner with a live session cannot demote or suspend themselves', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  sql.prepare("UPDATE workspace_members SET role='owner' WHERE id=?").run(target);
  sql.prepare('UPDATE workspace_installation_authority SET owner_id=? WHERE id=1').run(target);
  assert.equal(await applyWorkspaceMemberChange(db,target,memberSession,{...suspend,memberId:bootstrap,expectedRole:'owner'}),true);
  for (const change of [{...suspend, expectedRole: 'owner'}, {...promote, expectedRole:'owner',role:'admin'}] as const)
    assert.equal(await applyWorkspaceMemberChange(db,target,memberSession,change),false);
  assert.deepEqual((await listWorkspaceAudit(db,target,null)).events.map(e=>[e.action,e.targetId]),[['member.suspended',bootstrap]]);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM sessions').get()?.n,0);
});

test('database failures roll back auditing, membership changes and session revocation', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  for (const tableOperation of ['INSERT ON workspace_audit_events','DELETE ON workspace_member_sessions']) {
    sql.exec(`CREATE TRIGGER fail_change BEFORE ${tableOperation} BEGIN SELECT RAISE(ABORT,'write failed'); END`);
    await assert.rejects(applyWorkspaceMemberChange(db,bootstrap,bootstrapSession,suspend), /write failed/);
    assert.equal(sql.prepare('SELECT status FROM workspace_members WHERE id=?').get(target)?.status, 'active');
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_member_sessions').get()?.n,1);
    assert.deepEqual((await listWorkspaceAudit(db,bootstrap,null)).events,[]);
    sql.exec('DROP TRIGGER fail_change');
  }
});

test('owner audit keyset pagination covers timestamp ties exactly once, omits aged events and resolves available invitation names', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const issued = await createWorkspaceInvitation(db,bootstrap,'Invited Analyst','viewer');
  assert.equal(issued.status,'created');
  const [invite] = await listWorkspaceInvitations(db,bootstrap);
  const event = (await listWorkspaceAudit(db,bootstrap,null)).events[0];
  assert.equal(event.targetId,invite.id);
  assert.equal(event.targetName,'Invited Analyst');
  assert.equal(event.beforeRole,null);
  assert.equal(event.afterStatus,null);
  const time = Date.now()-1_000;
  const insert = sql.prepare(`INSERT INTO workspace_audit_events(id,actor_id,action,target_id,outcome,created_at)
    VALUES (?,?,'invitation.created',?,'success',?)`);
  const tieIds = Array.from({length:30},()=>crypto.randomUUID()).sort().reverse();
  for (const id of tieIds) insert.run(id,bootstrap,invite.id,time);
  insert.run(crypto.randomUUID(),bootstrap,invite.id,time-90*86_400_000);
  const first = await listWorkspaceAudit(db,bootstrap,null);
  assert.equal(first.events.length,25);
  assert.ok(first.nextCursor);
  insert.run(crypto.randomUUID(),bootstrap,invite.id,time+2_000);
  const second = await listWorkspaceAudit(db,bootstrap,first.nextCursor);
  assert.deepEqual([...first.events,...second.events].map(e=>e.id),[event.id,...tieIds]);
  assert.equal(second.nextCursor,null);
  assert.deepEqual(await listWorkspaceAudit(db,target,null),{events:[], nextCursor:null});
  assert.deepEqual(await listWorkspaceAudit(db,bootstrap,'invalid'),{events:[], nextCursor:null});
});

test('new invitation and member events keep their target display name across revocation, expiry and renames', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const issue = async (name: string) => {
    assert.equal((await createWorkspaceInvitation(db, bootstrap, name, 'admin')).status, 'created');
    return (await listWorkspaceInvitations(db, bootstrap))[0].id;
  };
  const revoked = await issue('Revoked analyst');
  assert.equal(await revokeWorkspaceInvitation(db, bootstrap, revoked), true);
  const expired = await issue('Expired analyst');
  sql.prepare('UPDATE workspace_invitations SET expires_at=0 WHERE id=?').run(expired);
  await db.batch(workspaceInvitationCleanup(db, Date.now()));
  assert.equal(await applyWorkspaceMemberChange(db, bootstrap, bootstrapSession, promote), true);
  sql.prepare("UPDATE workspace_members SET display_name='Renamed' WHERE id=?").run(target);
  const {events} = await listWorkspaceAudit(db, bootstrap, null);
  assert.deepEqual(events.map(event => [event.action, event.targetName]).sort(), [
    ['invitation.created', 'Expired analyst'], ['invitation.created', 'Revoked analyst'],
    ['invitation.revoked', 'Revoked analyst'], ['member.role_changed', 'Analyst']
  ]);
});

test('invitation creation and redemption resolve the enrolled identity after invitation housekeeping', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const invitation = createToken();
  const insert = sql.prepare(`INSERT INTO workspace_audit_events(id,actor_id,action,target_id,outcome,created_at)
    VALUES (?,?,?,?,'success',?)`);
  insert.run(crypto.randomUUID(), bootstrap, 'invitation.created', invitation, Date.now() - 2_000);
  insert.run(crypto.randomUUID(), target, 'invitation.redeemed', invitation, Date.now() - 1_000);
  insert.run(crypto.randomUUID(), bootstrap, 'invitation.revoked', createToken(), Date.now());
  const ambiguousId = createToken();
  insert.run(crypto.randomUUID(), bootstrap, 'invitation.created', ambiguousId, Date.now());
  insert.run(crypto.randomUUID(), target, 'invitation.redeemed', ambiguousId, Date.now());
  const otherActor = createToken();
  sql.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at,display_name)
    VALUES (?,'admin','active','en','UTC','USD','2026-12-01','Other analyst')`).run(otherActor);
  insert.run(crypto.randomUUID(), otherActor, 'invitation.redeemed', ambiguousId, Date.now());
  const { events } = await listWorkspaceAudit(db, bootstrap, null);
  assert.deepEqual(events.filter(event => event.targetId !== ambiguousId).map(event => event.targetName), [null, 'Analyst', 'Analyst']);
  assert.equal(events.find(event => event.action === 'invitation.created' && event.targetId === ambiguousId)?.targetName, null);
});

test('the schema upgrade preserves all 0098 audit rows and accepts the session-bound reauthentication record', () => {
  using sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql') && name.startsWith('00') && name < '0099').sort())
    sql.exec(readFileSync(new URL(name,migrations), 'utf8'));
  sql.exec(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at,display_name) VALUES
      ('pending-member','admin','pending','en','UTC','USD','2026-12-01','Pending analyst'),
      ('enrolled-member','admin','active','en','UTC','USD','2026-12-01','Enrolled analyst');
    INSERT INTO workspace_invitations(id,member_id,role,code_hash,expires_at)
      VALUES ('pending-invite','pending-member','admin','fixture-hash',0);
    INSERT INTO workspace_audit_events VALUES
      ('old-event','bootstrap-owner','invitation.revoked','old-invite','success',123),
      ('pending','bootstrap-owner','invitation.created','pending-invite','success',124),
      ('created','bootstrap-owner','invitation.created','cleaned-invite','success',125),
      ('redeemed','enrolled-member','invitation.redeemed','cleaned-invite','success',126)`);
  const previous = sql.prepare('SELECT * FROM workspace_audit_events ORDER BY id').all();
  const upgrade = readdirSync(migrations).find(name => name.startsWith('0099_'));
  assert.ok(upgrade, '0099 upgrade is available');
  sql.exec(readFileSync(new URL(upgrade,migrations), 'utf8'));
  sql.exec("DELETE FROM workspace_invitations WHERE expires_at=0");
  assert.equal(sql.prepare("SELECT id FROM workspace_members WHERE id='pending-member'").get(),undefined);
  sql.exec("UPDATE workspace_members SET display_name='Renamed analyst' WHERE id='enrolled-member'");
  assert.deepEqual(sql.prepare('SELECT id,actor_id,action,target_id,outcome,created_at FROM workspace_audit_events ORDER BY id').all(), previous);
  assert.deepEqual(sql.prepare('SELECT id,target_name FROM workspace_audit_events ORDER BY id').all().map(r => [r.id,r.target_name]), [
    ['created','Enrolled analyst'], ['old-event',null], ['pending','Pending analyst'], ['redeemed','Enrolled analyst']
  ]);
  sql.prepare(`INSERT INTO workspace_member_reauth
    (session_hash,actor_id,origin,challenge,member_id,action,role,expected_role,expected_status,expires_at)
    VALUES (?,?,?,?,?,'suspend',NULL,'viewer','active',0)`).run(bootstrapSession,bootstrap,'https://example.test','challenge',target);
  assert.equal(sql.prepare('DELETE FROM workspace_member_reauth WHERE expires_at<=0 RETURNING challenge').get()?.challenge,'challenge');
});
