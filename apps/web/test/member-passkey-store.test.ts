import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { workspaceInvitationFixture } from './workspace-invitation-fixture.ts';

import {
  listMemberPasskeys, addMemberPasskey, removeMemberPasskey, saveMemberPasskeyChallenge,
  consumeMemberPasskeyChallenge, expireMemberPasskeyChallenges, expirePasskeyAuditEvents, memberHasPasskeyCapacity
} from '../src/lib/server/member-passkey-store.ts';
import { listWorkspaceAudit } from '../src/lib/server/workspace-member-administration.ts';

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const origin = 'https://example.test';
const context = { memberId: 'analyst', sessionHash: 'active-session', origin };

function enrolled(sql: DatabaseSync, id: string, key: string, session: string) {
  sql.prepare(`INSERT INTO workspace_members(id,display_name,role,status,locale,time_zone,display_currency,created_at)
    VALUES (?,?,'viewer','active','en','UTC','USD','2026-12-01')`).run(id,id);
  sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(session,id,Date.now()+60000);
  sql.prepare(`INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,created_at)
    VALUES (?,?,?,'public',0,10)`).run(key,id,origin);
}

test('migration preserves enrolled credentials, member and invitation audit snapshots and legacy write compatibility', () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql') && name < '0101').sort())
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  enrolled(sql,context.memberId,'first','active-session');
  sql.exec(`INSERT INTO workspace_audit_events VALUES
    ('event1','owner','member.role_changed','analyst','success',123,'Old Name','admin','viewer','active','active'),
    ('event2','owner','invitation.created','invite','success',124,NULL,NULL,NULL,NULL,NULL);
    INSERT INTO admin(id,access_hash,canonical_origin,locale,time_zone,display_currency,created_at)
    VALUES (1,'hash','https://example.test','en','UTC','USD','2026-12-01');
    INSERT INTO passkey_accounts VALUES (1,'old-handle');
    INSERT INTO passkeys VALUES ('old-key',1,'https://example.test','public',1,'Name',1)`);
  const events = sql.prepare('SELECT * FROM workspace_audit_events ORDER BY id').all();
  const owner = sql.prepare('SELECT * FROM passkeys JOIN passkey_accounts USING(admin_id)').get();
  for (const name of readdirSync(migrations).filter(name => name.startsWith('0101') && name.endsWith('.sql')))
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  assert.deepEqual(sql.prepare('SELECT * FROM workspace_audit_events ORDER BY id').all(),events);
  assert.deepEqual(sql.prepare('SELECT * FROM passkeys JOIN passkey_accounts USING(admin_id)').get(),owner);
  assert.equal(sql.prepare('SELECT * FROM workspace_member_passkeys').get()?.label,null);
  sql.exec(`DELETE FROM passkeys WHERE id='old-key';
    INSERT INTO passkeys VALUES ('new-key',1,'https://example.test','public',0,'Secret label',2)`);
  assert.deepEqual(sql.prepare('SELECT * FROM workspace_audit_events ORDER BY id').all(),events);
});

const credential = { id: 'new-credential', publicKey: 'new-public-key', counter: 2 };
const authorization = { action: 'add', purpose: 'authorize', label: 'Laptop', credentialId: null, challenge: 'permission' } as const;
const registration = { ...authorization, purpose: 'register', credentialId: 'existing-key', challenge: 'enrollment' } as const;

function fixture(sql: DatabaseSync) {
  const db = workspaceInvitationFixture(sql);
  enrolled(sql,context.memberId,'existing-key',context.sessionHash);
  enrolled(sql,'other','other-key','other-session');
  return db;
}

test('challenges bind to the active actor, browser, origin and purpose, and only one consumer gets the pending operation', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const wrongActor = {...context, memberId:'other'};
  assert.equal(await saveMemberPasskeyChallenge(db,wrongActor,authorization),false);
  assert.equal(await saveMemberPasskeyChallenge(db,context,{...registration,credentialId:'other-key'}),false);
  assert.equal(await saveMemberPasskeyChallenge(db,context,authorization),true);
  assert.equal(await saveMemberPasskeyChallenge(db,context,registration),true);
  for (const wrong of [wrongActor,{...context, sessionHash:'other-session'},{...context, origin:'https://elsewhere.test'}])
    assert.equal(await consumeMemberPasskeyChallenge(db,wrong,'register'),null);
  const removal = { ...authorization,action:'remove',label:null,credentialId:'existing-key',challenge:'delete' } as const;
  assert.equal(await saveMemberPasskeyChallenge(db,context,removal),true);
  const claims = await Promise.all([consumeMemberPasskeyChallenge(db,context,'authorize'),consumeMemberPasskeyChallenge(db,context,'authorize')]);
  assert.equal(claims.filter(Boolean).length,1);
  assert.deepEqual({...claims.find(Boolean)}, {action:'remove',label:null,credentialId:'existing-key',challenge:'delete'});
  assert.deepEqual({...await consumeMemberPasskeyChallenge(db,context,'register')},
    {action:'add',label:'Laptop',credentialId:'existing-key',challenge:'enrollment'});
});

test('expired and suspended sessions cannot issue or consume challenges; expiry cleanup is bounded', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  for (const [change,restore] of [
    ["UPDATE workspace_members SET status='suspended' WHERE id='analyst'","UPDATE workspace_members SET status='active' WHERE id='analyst'"],
    ["UPDATE workspace_member_sessions SET expires_at=0 WHERE member_id='analyst'",`UPDATE workspace_member_sessions SET expires_at=${Date.now()+60000} WHERE member_id='analyst'`]
  ]) {
    assert.ok(await saveMemberPasskeyChallenge(db,context,authorization));
    sql.exec(change);
    assert.equal(await saveMemberPasskeyChallenge(db,context,registration),false);
    assert.equal(await consumeMemberPasskeyChallenge(db,context,'authorize'),null);
    sql.exec(restore);
  }
  const before = Date.now();
  for (let i=0;i<21;i++) {
    const sessionHash = 'temp-'+i;
    sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(sessionHash,context.memberId,before+60000);
    await saveMemberPasskeyChallenge(db,{...context,sessionHash},authorization);
  }
  const expiry = Number(sql.prepare("SELECT expires_at FROM workspace_member_passkey_challenges WHERE session_hash='temp-0'").get()?.expires_at);
  assert.ok(expiry >= before+300000 && expiry <= Date.now()+300000);
  sql.exec("UPDATE workspace_member_passkey_challenges SET expires_at=0 WHERE session_hash LIKE 'temp-%'");
  assert.equal(await consumeMemberPasskeyChallenge(db,{...context,sessionHash:'temp-0'},'authorize'),null);
  await expireMemberPasskeyChallenges(db,Date.now()).run();
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_member_passkey_challenges WHERE expires_at=0').get()?.n,1);
  assert.ok(await consumeMemberPasskeyChallenge(db,context,'authorize'));
});

test('list and mutations bind ownership, live sessions, origin and the credential that authorized the change', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const wrongOrigin = {...context,origin:'https://elsewhere.test'};
  assert.deepEqual((await listMemberPasskeys(db,context.memberId,origin)).map(key=>({...key})), [
    {id:'existing-key',createdAt:10,label:null}
  ]);
  assert.deepEqual(await listMemberPasskeys(db,context.memberId,wrongOrigin.origin),[]);
  for (const wrong of [wrongOrigin,{...context,sessionHash:'other-session'},{...context,memberId:'other'}]) {
    assert.equal(await addMemberPasskey(db,wrong,'Secret label','existing-key',credential),false);
    assert.equal(await removeMemberPasskey(db,wrong,'existing-key','existing-key'),false);
  }
  assert.equal(await addMemberPasskey(db,context,'Secret label','other-key',credential),false);
  assert.ok(await addMemberPasskey(db,context,'Secret label','existing-key',credential));
  assert.equal((await listMemberPasskeys(db,context.memberId,origin))[0].label,'Secret label');
  for (const [change,restore] of [
    ["UPDATE workspace_members SET status='suspended' WHERE id='analyst'","UPDATE workspace_members SET status='active' WHERE id='analyst'"],
    ["UPDATE workspace_member_sessions SET expires_at=0 WHERE member_id='analyst'",`UPDATE workspace_member_sessions SET expires_at=${Date.now()+60000} WHERE member_id='analyst'`]
  ]) {
    sql.exec(change);
    assert.equal(await addMemberPasskey(db,context,'Another','existing-key',{...credential,id:'third'}),false);
    assert.equal(await removeMemberPasskey(db,context,'new-credential','existing-key'),false);
    sql.exec(restore);
  }
  assert.equal(await removeMemberPasskey(db,context,'other-key','existing-key'),false);
  assert.equal(await removeMemberPasskey(db,context,'existing-key','other-key'),false);
  assert.ok(await removeMemberPasskey(db,context,'existing-key','new-credential'));
  assert.equal(await addMemberPasskey(db,context,'Another','existing-key',{...credential,id:'third'}),false);
  assert.equal(await removeMemberPasskey(db,context,'new-credential','existing-key'),false);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_audit_events').get()?.n,0);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_passkey_audit_events').get()?.n,2);
  const events = (await listWorkspaceAudit(db,'bootstrap-owner',null)).events;
  assert.deepEqual(events.map(({action})=>action).sort(),['passkey.added','passkey.removed']);
  for (const event of events) {
    assert.equal(event.targetId,context.memberId);
    assert.equal(event.targetName,context.memberId);
    assert.equal(event.actorId,context.memberId);
    assert.doesNotMatch(JSON.stringify(event),/Secret label|new-credential|new-public-key|existing-key/);
  }
});

test('conflicting IDs and the member limit reject without recording a success', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  sql.exec(`INSERT INTO passkey_accounts VALUES (1,'handle');
    INSERT INTO passkeys VALUES ('legacy-key',1,'https://example.test','public',0,'Name',1)`);
  const add = (id: string) => addMemberPasskey(db,context,'Label','existing-key',{...credential,id});
  for (const id of ['legacy-key','other-key','existing-key']) assert.equal(await add(id),false);
  for (let i=1;i<19;i++) assert.ok(await add('new-'+i));
  assert.deepEqual((await Promise.all([add('penultimate'),add('final')])).sort(),[false,true]);
  assert.equal((await listMemberPasskeys(db,context.memberId,origin)).length,20);
  assert.equal((await listWorkspaceAudit(db,'bootstrap-owner',null)).events.length,19);
});

test('competing deletions preserve a credential for this origin even with another origin enrolled', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  assert.ok(await addMemberPasskey(db,context,'Label','existing-key',credential));
  sql.prepare(`INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,created_at)
    VALUES ('foreign-origin',?,'https://elsewhere.test','public',0,10)`).run(context.memberId);
  const removals = await Promise.all(['existing-key',credential.id].map(id=>removeMemberPasskey(db,context,id,id)));
  assert.deepEqual(removals.sort(),[false,true]);
  assert.equal((await listMemberPasskeys(db,context.memberId,origin)).length,1);
  assert.equal((await listWorkspaceAudit(db,'bootstrap-owner',null)).events.filter(e=>e.action==='passkey.removed').length,1);
});

test('audit and credential writes roll back together when either fails', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  for (const failure of ['INSERT ON workspace_passkey_audit_events','INSERT ON workspace_member_passkeys']) {
    sql.exec(`CREATE TRIGGER fail_write BEFORE ${failure} BEGIN SELECT RAISE(ABORT,'failure'); END`);
    await assert.rejects(addMemberPasskey(db,context,'Label','existing-key',credential),/failure/);
    assert.equal((await listWorkspaceAudit(db,'bootstrap-owner',null)).events.length,0);
    assert.equal((await listMemberPasskeys(db,context.memberId,origin)).length,1);
    sql.exec('DROP TRIGGER fail_write');
  }
  assert.ok(await addMemberPasskey(db,context,'Label','existing-key',credential));
  sql.exec("CREATE TRIGGER fail_write BEFORE DELETE ON workspace_member_passkeys BEGIN SELECT RAISE(ABORT,'failure'); END");
  await assert.rejects(removeMemberPasskey(db,context,'existing-key',credential.id),/failure/);
  assert.equal((await listWorkspaceAudit(db,'bootstrap-owner',null)).events.length,1);
  assert.equal((await listMemberPasskeys(db,context.memberId,origin)).length,2);
});

test('the owner can page through both audit sources in order across timestamp ties and concurrent inserts', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const time = Date.now()-1000;
  const invitation = sql.prepare(`INSERT INTO workspace_audit_events (id,actor_id,action,target_id,outcome,created_at)
    VALUES (?,'actor','invitation.created','invite','success',?)`);
  const passkey = sql.prepare(`INSERT INTO workspace_passkey_audit_events (id,actor_id,action,target_id,outcome,created_at)
    VALUES (?,'analyst','passkey.added','analyst','success',?)`);
  for (let id=100;id<=169;id++) (id%2 ? invitation : passkey).run(String(id),time);
  passkey.run('expired',time-90*86400000);
  assert.deepEqual(await listWorkspaceAudit(db,'analyst',null),{events:[],nextCursor:null});
  const first = await listWorkspaceAudit(db,'bootstrap-owner',null);
  invitation.run('new-invitation',time+10);
  passkey.run('new-passkey',time+10);
  assert.ok(first.nextCursor);
  const second = await listWorkspaceAudit(db,'bootstrap-owner',first.nextCursor);
  assert.ok(second.nextCursor);
  const third = await listWorkspaceAudit(db,'bootstrap-owner',second.nextCursor);
  assert.equal(third.nextCursor,null);
  assert.deepEqual([...first.events,...second.events,...third.events].map(e=>e.id),Array.from({length:70},(_,n)=>String(169-n)));
});

test('collector removes at most twenty passkey audit events outside the 90-day window', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const now = Date.now();
  const cutoff = now - 90 * 86400000;
  const insert = sql.prepare(`INSERT INTO workspace_passkey_audit_events (id,actor_id,action,target_id,outcome,created_at)
    VALUES (?,'analyst','passkey.removed','analyst','success',?)`);
  for (let n=0;n<21;n++) insert.run(String(n),cutoff);
  insert.run('recent',cutoff+1);
  await expirePasskeyAuditEvents(db,now).run();
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_passkey_audit_events').get()?.n,2);
  await expirePasskeyAuditEvents(db,now).run();
  assert.deepEqual(sql.prepare('SELECT id FROM workspace_passkey_audit_events').all().map(row=>row.id),['recent']);
});

test('capacity counts a member’s credentials across origins before starting another ceremony', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  assert.ok(await memberHasPasskeyCapacity(db,context.memberId));
  const insert = sql.prepare(`INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,created_at)
    VALUES (?,?,'https://elsewhere.test','public',0,10)`);
  for (let n=0;n<19;n++) insert.run(String(n),context.memberId);
  assert.equal(await memberHasPasskeyCapacity(db,context.memberId),false);
  assert.ok(await memberHasPasskeyCapacity(db,'other'));
});
