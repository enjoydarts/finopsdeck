import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, digestToken } from '../../../packages/core/src/security.ts';
import { workspaceInvitationFixture } from './workspace-invitation-fixture.ts';
import { listWorkspaceAudit } from '../src/lib/server/workspace-member-administration.ts';
import { addMemberPasskey, removeMemberPasskey } from '../src/lib/server/member-passkey-store.ts';
import {
  parseRecoveryOperation, readRecoveryApproval, saveRecoveryApproval, consumeRecoveryApproval,
  performRecoveryOperation, startRecoveryEnrollment, consumeRecoveryEnrollment, completeWorkspaceRecovery,
  listRecoveryRequests, workspaceRecoveryCleanup, type RecoveryOperation
} from '../src/lib/server/workspace-passkey-recovery.ts';

const origin = 'https://example.test';
const bootstrap = {memberId:'bootstrap-owner',sessionHash:createToken()};
const owner = {memberId:createToken(),sessionHash:createToken()};
const member = {memberId:createToken(),sessionHash:createToken()};
const ownerProof = {memberId:owner.memberId,credentialId:owner.memberId,origin,publicKey:'old'};
const issue: RecoveryOperation = {action:'issue',targetId:member.memberId,recoveryId:null};
const binding = createToken();
const key = {id:'replacement-key',publicKey:'replacement-public-key',counter:0};
const session = {hash:createToken(),expiresAt:Date.now()+3_600_000};

function fixture(sql: DatabaseSync) {
  const db = workspaceInvitationFixture(sql);
  sql.prepare('INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES (?,1,?)').run(bootstrap.sessionHash,session.expiresAt);
  for (const [actor,role] of [[owner,'owner'],[member,'viewer']] as const) {
    sql.prepare(`INSERT INTO workspace_members(id,display_name,role,status,locale,time_zone,display_currency,theme,created_at)
      VALUES (?,'Display name',?,'active','ja','Asia/Tokyo','JPY','dark','2026-12-01')`).run(actor.memberId,role);
    sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(actor.sessionHash,actor.memberId,session.expiresAt);
    sql.prepare('INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,created_at) VALUES (?,?,?,\'old\',0,0)')
      .run(actor.memberId,actor.memberId,origin);
  }
  return db;
}

async function issueCode(db: D1Database, op = issue) {
  const approval = await readRecoveryApproval(db, bootstrap, op);
  assert.ok(approval);
  const response = await performRecoveryOperation(db, bootstrap, approval);
  assert.ok(response.ok && response.code);
  return response.code;
}

const build = async () => ({challenge:createToken()});
async function enrollment(db: D1Database, code: string) {
  assert.ok(await startRecoveryEnrollment(db,code,origin,binding,build));
  const pending = await consumeRecoveryEnrollment(db,binding,origin);
  assert.ok(pending);
  return pending;
}

test('approval binds an active owner session, target, operation and canonical origin and cannot be replayed', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  for (const bad of [null,{}, {...issue,action:'revoke'}, {...issue,recoveryId:createToken()}])
    assert.equal(parseRecoveryOperation(bad),null);
  assert.deepEqual(parseRecoveryOperation({action:'issue',targetId:issue.targetId}),issue);
  for (const actor of [member,{...owner,sessionHash:bootstrap.sessionHash}]) assert.equal(await readRecoveryApproval(db,actor,issue),null);
  assert.equal(await readRecoveryApproval(db,owner,{...issue,targetId:owner.memberId}),null);
  const approval = await readRecoveryApproval(db,owner,issue);
  assert.ok(approval);
  assert.equal(await saveRecoveryApproval(db,owner,origin,approval,'step-up'),true);
  assert.equal(await consumeRecoveryApproval(db,bootstrap,origin),null);
  assert.equal(await consumeRecoveryApproval(db,owner,'https://wrong.test'),null);
  const consumed = await consumeRecoveryApproval(db,owner,origin);
  assert.ok(consumed);
  assert.equal(consumed.challenge,'step-up');
  assert.deepEqual({...consumed.approval}, {...approval});
  assert.equal(await consumeRecoveryApproval(db,owner,origin),null);
  assert.deepEqual(await performRecoveryOperation(db,bootstrap,approval),{ok:false});
  sql.prepare("UPDATE workspace_members SET role='admin' WHERE id=?").run(member.memberId);
  sql.prepare("UPDATE workspace_members SET role='viewer' WHERE id=?").run(member.memberId);
  assert.deepEqual(await performRecoveryOperation(db,owner,approval,ownerProof),{ok:false});
});

test('replacement, exact-request revocation, expiry and ownership changes permanently invalidate codes', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const first = await issueCode(db);
  const [old] = await listRecoveryRequests(db,bootstrap.memberId);
  const revoke = await readRecoveryApproval(db,owner,{...issue,action:'revoke',recoveryId:old.id});
  assert.ok(revoke);
  const second = await issueCode(db);
  assert.equal(await startRecoveryEnrollment(db,first,origin,binding,build),null);
  assert.deepEqual(await performRecoveryOperation(db,owner,revoke,ownerProof),{ok:false});
  const [current] = await listRecoveryRequests(db,owner.memberId);
  assert.deepEqual(Object.keys(current).sort(),['displayName','expiresAt','id','memberId']);
  assert.ok(current.expiresAt>Date.now()+29*60_000 && current.expiresAt<=Date.now()+30*60_000);
  assert.deepEqual(await listRecoveryRequests(db,member.memberId),[]);
  assert.equal(second.length,43);
  assert.equal(sql.prepare('SELECT code_hash FROM workspace_passkey_recoveries').get()?.code_hash,await digestToken(second));
  assert.ok(await startRecoveryEnrollment(db,second,origin,binding,build));
  const exact = await readRecoveryApproval(db,owner,{...issue,action:'revoke',recoveryId:current.id});
  assert.ok(exact);
  assert.deepEqual(await performRecoveryOperation(db,owner,exact,ownerProof),{ok:true});
  assert.equal(await consumeRecoveryEnrollment(db,binding,origin),null);
  const stale = await issueCode(db);
  const setOwner = sql.prepare('UPDATE workspace_installation_authority SET owner_id=? WHERE id=1');
  setOwner.run(owner.memberId);
  sql.prepare("UPDATE workspace_members SET role='viewer' WHERE id=?").run(bootstrap.memberId);
  sql.prepare("UPDATE workspace_members SET role='owner' WHERE id=?").run(bootstrap.memberId);
  assert.equal(await startRecoveryEnrollment(db,stale,origin,binding,build),null);
  setOwner.run(bootstrap.memberId);
  const expired = await issueCode(db);
  sql.exec('UPDATE workspace_passkey_recoveries SET expires_at=0');
  assert.equal(await startRecoveryEnrollment(db,expired,origin,binding,build),null);
  await db.batch(workspaceRecoveryCleanup(db,Date.now()));
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_passkey_recoveries').get()?.n,0);
});

test('recovery preserves identity and preferences, invalidates all previous credentials, sessions and owner grants and claims once', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const code = await issueCode(db,{...issue,targetId:owner.memberId});
  assert.equal(await startRecoveryEnrollment(db,code,'https://wrong.test',binding,build),null);
  const options = await startRecoveryEnrollment(db,code,origin,binding,async account => {
    assert.deepEqual({...account},{id:owner.memberId,displayName:'Display name',credentialIds:[owner.memberId]});
    return {challenge:'first'};
  });
  assert.ok(options);
  const nextBinding = createToken();
  assert.ok(await startRecoveryEnrollment(db,code,origin,nextBinding,build));
  assert.equal(await consumeRecoveryEnrollment(db,binding,origin),null);
  assert.equal(await consumeRecoveryEnrollment(db,nextBinding,'https://wrong.test'),null);
  const pending = await consumeRecoveryEnrollment(db,nextBinding,origin);
  assert.ok(pending);
  assert.equal(await consumeRecoveryEnrollment(db,nextBinding,origin),null);
  const complete = (p = pending, o = origin) => completeWorkspaceRecovery(db,p,o,key,session);
  assert.equal(await complete({...pending,memberId:member.memberId}),false);
  assert.equal(await complete(pending,'https://wrong.test'),false);
  assert.deepEqual((await Promise.all([complete(),complete()])).sort(),[false,true]);
  assert.deepEqual(sql.prepare('SELECT id FROM workspace_member_passkeys WHERE member_id=?').all(owner.memberId).map(r=>r.id),[key.id]);
  assert.deepEqual(sql.prepare('SELECT token_hash FROM workspace_member_sessions WHERE member_id=?').all(owner.memberId).map(r=>r.token_hash),[session.hash]);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_member_sessions WHERE member_id=?').get(member.memberId)?.n,1);
  assert.deepEqual({...sql.prepare('SELECT role,status,locale,theme,mcp_grant_epoch FROM workspace_members WHERE id=?').get(owner.memberId)},
    {role:'owner',status:'active',locale:'ja',theme:'dark',mcp_grant_epoch:1});
  const {events} = await listWorkspaceAudit(db,bootstrap.memberId,null);
  assert.deepEqual(events.map(e=>[e.action,e.actorId,e.targetId]).sort(),[
    ['recovery.completed',owner.memberId,owner.memberId],['recovery.issued',bootstrap.memberId,owner.memberId]
  ]);
  for (const secret of [code,await digestToken(code),nextBinding,pending.challenge,key.id,key.publicKey,session.hash]) assert.ok(!JSON.stringify(events).includes(secret));
  assert.equal(await startRecoveryEnrollment(db,code,origin,binding,build),null);
});

test('colliding credentials and a failed session write leave the recovery, old sessions and passkeys intact', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const code = await issueCode(db);
  const pending = await enrollment(db,code);
  sql.exec("INSERT INTO passkey_accounts VALUES (1,'bootstrap-handle'); INSERT INTO passkeys VALUES ('bootstrap-key',1,'https://example.test','key',0,'old',0)");
  for (const id of ['bootstrap-key',owner.memberId,member.memberId]) assert.equal(await completeWorkspaceRecovery(db,pending,origin,{...key,id},session),false);
  sql.exec("CREATE TRIGGER fail_session BEFORE INSERT ON workspace_member_sessions BEGIN SELECT RAISE(ABORT,'write failed'); END");
  await assert.rejects(completeWorkspaceRecovery(db,pending,origin,key,session),/write failed/);
  assert.equal((await listRecoveryRequests(db,bootstrap.memberId)).length,1);
  assert.deepEqual(sql.prepare('SELECT id FROM workspace_member_passkeys WHERE member_id=?').all(member.memberId).map(r=>r.id),[member.memberId]);
  assert.deepEqual(sql.prepare('SELECT token_hash FROM workspace_member_sessions WHERE member_id=?').all(member.memberId).map(r=>r.token_hash),[member.sessionHash]);
  assert.deepEqual((await listWorkspaceAudit(db,bootstrap.memberId,null)).events.map(e=>e.action),['recovery.issued']);
  sql.exec('DROP TRIGGER fail_session');
  sql.prepare("UPDATE workspace_members SET status='suspended' WHERE id=?").run(member.memberId);
  sql.prepare("UPDATE workspace_members SET status='active' WHERE id=?").run(member.memberId);
  assert.equal(await completeWorkspaceRecovery(db,pending,origin,key,session),false);
});

test('expired approval, ended session and an owner demotion invalidate previously approved operations', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const approval = await readRecoveryApproval(db,owner,issue);
  assert.ok(approval);
  assert.equal(await saveRecoveryApproval(db,owner,origin,approval,'old'),true);
  sql.exec('UPDATE workspace_recovery_approvals SET expires_at=0');
  assert.equal(await consumeRecoveryApproval(db,owner,origin),null);
  assert.equal(await saveRecoveryApproval(db,owner,origin,approval,'reauthenticate'),true);
  sql.prepare("UPDATE workspace_members SET role='viewer' WHERE id=?").run(owner.memberId);
  sql.prepare("UPDATE workspace_members SET role='owner' WHERE id=?").run(owner.memberId);
  assert.equal(await consumeRecoveryApproval(db,owner,origin),null);
  assert.equal(await saveRecoveryApproval(db,owner,origin,approval,'stale'),false);
  assert.deepEqual(await performRecoveryOperation(db,owner,approval,ownerProof),{ok:false});
  const latest = await readRecoveryApproval(db,owner,issue);
  assert.ok(latest);
  sql.prepare('DELETE FROM workspace_member_sessions WHERE token_hash=?').run(owner.sessionHash);
  assert.deepEqual(await performRecoveryOperation(db,owner,latest,ownerProof),{ok:false});
});

test('recovery of an issuing owner invalidates their outstanding codes and approvals even after a new session', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const approval = await readRecoveryApproval(db,owner,issue);
  assert.ok(approval);
  const issued = await performRecoveryOperation(db,owner,approval,ownerProof);
  assert.ok(issued.ok && issued.code);
  const awaiting = await enrollment(db,issued.code);
  assert.equal(await saveRecoveryApproval(db,owner,origin,approval,'approved'),true);
  const recovery = await enrollment(db,await issueCode(db,{...issue,targetId:owner.memberId}));
  assert.equal(await completeWorkspaceRecovery(db,recovery,origin,key,session),true);
  assert.equal(await consumeRecoveryApproval(db,owner,origin),null);
  assert.equal(await consumeRecoveryApproval(db,{...owner,sessionHash:session.hash},origin),null);
  assert.equal(await completeWorkspaceRecovery(db,awaiting,origin,{...key,id:'another-key'},{...session,hash:createToken()}),false);
  assert.deepEqual(await listRecoveryRequests(db,bootstrap.memberId),[]);
  assert.deepEqual(await performRecoveryOperation(db,owner,approval,ownerProof),{ok:false});
});

test('target changes while generating options and request expiry during verification prevent enrollment', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const stale = await issueCode(db);
  assert.equal(await startRecoveryEnrollment(db,stale,origin,binding,async () => {
    sql.prepare("UPDATE workspace_members SET role='admin' WHERE id=?").run(member.memberId);
    sql.prepare("UPDATE workspace_members SET role='viewer' WHERE id=?").run(member.memberId);
    return {challenge:'invalidated'};
  }),null);
  const code = await issueCode(db);
  assert.ok(await startRecoveryEnrollment(db,code,origin,binding,build));
  sql.exec('UPDATE workspace_recovery_challenges SET expires_at=0');
  assert.equal(await consumeRecoveryEnrollment(db,binding,origin),null);
  const pending = await enrollment(db,code);
  sql.exec('UPDATE workspace_passkey_recoveries SET expires_at=0');
  assert.equal(await completeWorkspaceRecovery(db,pending,origin,key,session),false);
});

test('replacement failure preserves the already issued code and its browser challenge', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const code = await issueCode(db);
  assert.ok(await startRecoveryEnrollment(db,code,origin,binding,build));
  const approval = await readRecoveryApproval(db,bootstrap,issue);
  assert.ok(approval);
  sql.exec("CREATE TRIGGER fail_issue BEFORE INSERT ON workspace_passkey_recoveries BEGIN SELECT RAISE(ABORT,'write failed'); END");
  await assert.rejects(performRecoveryOperation(db,bootstrap,approval),/write failed/);
  assert.ok(await consumeRecoveryEnrollment(db,binding,origin));
  assert.deepEqual((await listWorkspaceAudit(db,bootstrap.memberId,null)).events.map(e=>e.action),['recovery.issued']);
});

test('passkey changes on either side of recovery leave exactly the replacement and reject the old session', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const pending = await enrollment(db,await issueCode(db));
  const context = {...member,origin};
  assert.equal(await removeMemberPasskey(db,context,member.memberId,member.memberId),false);
  assert.equal(await addMemberPasskey(db,context,'Backup',member.memberId,{...key,id:'backup'}),true);
  assert.equal(await removeMemberPasskey(db,context,member.memberId,'backup'),true);
  assert.equal(await completeWorkspaceRecovery(db,pending,origin,key,session),true);
  assert.equal(await removeMemberPasskey(db,context,key.id,'backup'),false);
  assert.equal(await addMemberPasskey(db,context,'Old session','backup',{...key,id:'late-key'}),false);
  assert.deepEqual(sql.prepare('SELECT id FROM workspace_member_passkeys WHERE member_id=?').all(member.memberId).map(r=>r.id),[key.id]);
  assert.equal(sql.prepare('SELECT mcp_grant_epoch FROM workspace_members WHERE id=?').get(member.memberId)?.mcp_grant_epoch,0);
});

test('all three audit sources paginate timestamp ties together and older readers retain their event vocabulary', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const now = Date.now();
  const tables = ['workspace_audit_events','workspace_passkey_audit_events','workspace_recovery_audit_events'];
  const actions = ['invitation.created','passkey.added','recovery.issued'];
  const ids: string[] = [];
  for (let i=0;i<90;i++) {
    const id = crypto.randomUUID();
    const source = i%3;
    sql.prepare(`INSERT INTO ${tables[source]}(id,actor_id,action,target_id,target_name,outcome,created_at)
      VALUES (?,?,?,?,'Display name','success',?)`).run(id,bootstrap.memberId,actions[source],member.memberId,now);
    ids.push(id);
  }
  const seen: string[] = [];
  let cursor: string|null = null;
  do {
    const page = await listWorkspaceAudit(db,bootstrap.memberId,cursor);
    seen.push(...page.events.map(e=>e.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen,ids.sort().reverse());
  const previous = sql.prepare('SELECT DISTINCT action FROM workspace_audit_events UNION SELECT DISTINCT action FROM workspace_passkey_audit_events').all();
  assert.deepEqual(previous.map(r=>r.action),['invitation.created','passkey.added']);
  sql.exec('UPDATE workspace_recovery_audit_events SET created_at=0');
  await db.batch(workspaceRecoveryCleanup(db,now));
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM workspace_recovery_audit_events').get()?.n,10);
});

test('upgrading a populated 0101 workspace preserves its settings, sessions, credentials and existing MCP epoch', () => {
  using sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql') && file<'0102').sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO admin(id,access_hash,canonical_origin,locale,time_zone,display_currency,created_at)
      VALUES (1,'original-hash','https://example.test','ja','Asia/Tokyo','JPY','2026-12-01');
    INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at,theme,mcp_grant_epoch)
      VALUES ('deployed-owner','owner','active','en','Europe/Rome','EUR','2026-12-01','dark',7);
    INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES ('bootstrap-session',1,123);
    INSERT INTO workspace_member_sessions VALUES ('member-session','deployed-owner',234);
    INSERT INTO passkey_accounts VALUES (1,'original-handle');
    INSERT INTO passkeys VALUES ('old-bootstrap-key',1,'https://example.test','old-bootstrap-public',3,'Key',0);
    INSERT INTO workspace_member_passkeys VALUES ('old-member-key','deployed-owner','https://example.test','original-public',9,0,'Original');`);
  const snapshot = () => [
    'SELECT * FROM admin','SELECT * FROM sessions','SELECT * FROM workspace_member_sessions',
    'SELECT * FROM passkey_accounts','SELECT * FROM passkeys','SELECT * FROM workspace_member_passkeys',
    'SELECT id,bootstrap_admin_id,role,status,locale,time_zone,display_currency,created_at,theme,mcp_grant_epoch FROM workspace_members ORDER BY id'
  ].map(query=>sql.prepare(query).all());
  const before = snapshot();
  sql.exec(readFileSync(new URL('0102_workspace_passkey_recovery.sql',migrations),'utf8'));
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(sql.prepare('SELECT recovery_revision FROM workspace_members').all().map(row=>row.recovery_revision),[0,0]);
});

test('one cleanup batch removes at most twenty expired rows per recovery table including cascades', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const addMember = sql.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
    VALUES (?,'viewer','active','ja','Asia/Tokyo','JPY','2026-12-01')`);
  const addRequest = sql.prepare(`INSERT INTO workspace_passkey_recoveries
    (id,member_id,code_hash,origin,target_revision,target_role,issuer_id,issuer_epoch,expires_at)
    VALUES (?,?,?,'https://example.test',0,'viewer','bootstrap-owner',0,?)`);
  const addChallenge = sql.prepare(`INSERT INTO workspace_recovery_challenges VALUES (?,?,'https://example.test','challenge',?)`);
  const addApproval = sql.prepare(`INSERT INTO workspace_recovery_approvals
    VALUES (?,'bootstrap-owner','https://example.test',0,'issue',?,0,'viewer',NULL,'challenge',?)`);
  for (let i=0; i<40; i++) {
    const targetId = createToken();
    const requestId = createToken();
    addMember.run(targetId);
    addRequest.run(requestId,targetId,createToken(),10_000+i);
    addChallenge.run(requestId,createToken(),1_000-i);
    addApproval.run(createToken(),targetId,500+i);
  }
  const counts = () => ['workspace_recovery_approvals','workspace_recovery_challenges','workspace_passkey_recoveries']
    .map(table=>Number(sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n));
  let previous = counts();
  for (let i=0; i<3; i++) {
    await db.batch(workspaceRecoveryCleanup(db,Date.now()));
    const current = counts();
    assert.ok(current.every((count,index)=>previous[index]-count<=20));
    previous = current;
  }
  assert.deepEqual(previous,[0,0,0]);
});

test('only the exact live passkey that verified the actor can commit recovery approval', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const bootstrapProof = {memberId:bootstrap.memberId,credentialId:'admin-key',origin,publicKey:'original'};
  sql.exec("INSERT INTO passkey_accounts VALUES (1,'bootstrap-handle'); INSERT INTO passkeys VALUES ('admin-key',1,'https://example.test','original',0,'key',0)");
  for (const [actor,proof,table] of [[owner,ownerProof,'workspace_member_passkeys'],[bootstrap,bootstrapProof,'passkeys']] as const) {
    const approval = await readRecoveryApproval(db,actor,issue);
    assert.ok(approval);
    assert.equal(await saveRecoveryApproval(db,actor,origin,approval,'step-up'),true);
    const consumed = await consumeRecoveryApproval(db,actor,origin);
    assert.ok(consumed);
    const commit = (verified?: typeof proof) => performRecoveryOperation(db,actor,consumed.approval,verified);
    if (actor===owner) assert.deepEqual(await commit(),{ok:false});
    for (const invalid of [
      {...proof,memberId:member.memberId}, {...proof,origin:'https://other.test'},
      {...proof,credentialId:member.memberId}, {...proof,publicKey:'unverified'}
    ]) assert.deepEqual(await commit(invalid),{ok:false});
    assert.ok((await commit(proof)).ok);
    sql.prepare(`UPDATE ${table} SET public_key='re-registered' WHERE id=?`).run(proof.credentialId);
    assert.deepEqual(await commit(proof),{ok:false});
    sql.prepare(`DELETE FROM ${table} WHERE id=?`).run(proof.credentialId);
    assert.deepEqual(await commit(proof),{ok:false});
  }
  assert.equal((await listWorkspaceAudit(db,bootstrap.memberId,null)).events.length,2);
});

test('the original two-minute deadline spans option generation, verification and the approval write', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const start = Math.floor(Date.now()/1000);
  let time = start;
  sql.function('unixepoch',{varargs:true},()=>time);
  const approval = await readRecoveryApproval(db,owner,issue);
  assert.ok(approval);
  time += 119;
  assert.equal(await saveRecoveryApproval(db,owner,origin,approval,'step-up'),true);
  const consumed = await consumeRecoveryApproval(db,owner,origin);
  assert.ok(consumed);
  time += 1;
  assert.deepEqual(await performRecoveryOperation(db,owner,consumed.approval,ownerProof),{ok:false});
  assert.equal(await saveRecoveryApproval(db,owner,origin,approval,'late'),false);
  assert.deepEqual(await listRecoveryRequests(db,owner.memberId),[]);
});

test('the five-minute enrollment deadline still applies during verification while the recovery code remains valid', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  let time = Math.floor(Date.now()/1000);
  sql.function('unixepoch',{varargs:true},()=>time);
  const code = await issueCode(db);
  assert.ok(await startRecoveryEnrollment(db,code,origin,binding,build));
  time += 299;
  const pending = await consumeRecoveryEnrollment(db,binding,origin);
  assert.ok(pending);
  time += 1;
  assert.equal(await completeWorkspaceRecovery(db,pending,origin,key,session),false);
  const restarted = await enrollment(db,code);
  assert.equal(await completeWorkspaceRecovery(db,restarted,origin,key,session),true);
});

test('the current custodian is protected while the previous bootstrap owner can recover the same WebAuthn identity', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const legacy = {...issue,targetId:bootstrap.memberId};
  const makeApproval = () => readRecoveryApproval(db,owner,legacy);
  assert.equal(await makeApproval(),null);
  const stale = await readRecoveryApproval(db,bootstrap,{...issue,targetId:owner.memberId});
  assert.ok(stale);
  const previousRequest = await performRecoveryOperation(db,bootstrap,stale);
  assert.ok(previousRequest.ok && previousRequest.code);
  const staleEnrollment = await enrollment(db,previousRequest.code);
  sql.prepare('UPDATE workspace_installation_authority SET owner_id=?,generation=1').run(owner.memberId);
  assert.equal(await readRecoveryApproval(db,bootstrap,{...issue,targetId:owner.memberId}),null);
  assert.equal(await completeWorkspaceRecovery(db,staleEnrollment,origin,key,session),false);
  sql.exec("INSERT INTO passkey_accounts VALUES(1,'old-user-handle'); INSERT INTO passkeys VALUES('legacy',1,'https://example.test','old-key',1,'Work laptop',0)");
  const approval = await makeApproval();
  assert.ok(approval);
  const request = await performRecoveryOperation(db,owner,approval,ownerProof);
  assert.ok(request.ok && request.code);
  const options = await startRecoveryEnrollment(db,request.code,origin,binding,async account=>({...account,challenge:'register'}));
  assert.equal(options?.id,'old-user-handle');
  assert.deepEqual(options?.credentialIds,['legacy']);
  const pending = await consumeRecoveryEnrollment(db,binding,origin);
  assert.ok(pending);
  assert.ok(await completeWorkspaceRecovery(db,pending,origin,key,session));
  assert.deepEqual(sql.prepare('SELECT id,public_key,label FROM passkeys').all().map(row=>({...row})),[
    {id:key.id,public_key:key.publicKey,label:'Work laptop'}
  ]);
  assert.deepEqual(sql.prepare('SELECT token_hash,installation_generation FROM sessions').all().map(row=>({...row})),[
    {token_hash:session.hash,installation_generation:1}
  ]);
  assert.equal(sql.prepare("SELECT user_handle FROM passkey_accounts WHERE admin_id=1").get()?.user_handle,'old-user-handle');
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_member_passkeys WHERE member_id=?').get(owner.memberId)?.n,1);
  assert.equal(sql.prepare("SELECT recovery_revision FROM workspace_members WHERE id='bootstrap-owner'").get()?.recovery_revision,1);
  assert.equal(await completeWorkspaceRecovery(db,pending,origin,key,{...session,hash:createToken()}),false);
});

test('the former-owner recovery migration preserves live member requests and their cascading browser bindings', () => {
  using sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql') && name<'0106').sort())
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  sql.exec(`INSERT INTO admin VALUES(1,'hash','https://example.test','en','UTC','USD','2026-12-01');
    INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
      VALUES('member','viewer','active','en','UTC','USD','2026-12-01');
    INSERT INTO workspace_passkey_recoveries VALUES('live','member','hash','https://example.test',0,'viewer','bootstrap-owner',0,100);
    INSERT INTO workspace_recovery_challenges VALUES('live','bound','https://example.test','challenge',90)`);
  const snapshot = () => ['workspace_passkey_recoveries','workspace_recovery_challenges'].map(table=>sql.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot();
  sql.exec(readFileSync(new URL('0106_workspace_former_owner_recovery.sql',migrations),'utf8'));
  assert.deepEqual(snapshot(),before);
  sql.exec("DELETE FROM workspace_passkey_recoveries WHERE id='live'");
  assert.deepEqual(snapshot(),[[],[]]);
  // A previous Worker can only issue or complete recovery after claiming its audit row.
  sql.exec(`UPDATE workspace_members SET role='owner' WHERE id='member';
    UPDATE workspace_installation_authority SET owner_id='member',generation=1;
    INSERT INTO workspace_recovery_audit_events VALUES('old-issue','bootstrap-owner','recovery.issued','member',NULL,'success',123)`);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_recovery_audit_events').get()?.n,0);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});
