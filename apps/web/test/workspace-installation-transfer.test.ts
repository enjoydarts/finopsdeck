import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createToken } from '../../../packages/core/src/security.ts';
import { workspaceInvitationFixture } from './workspace-invitation-fixture.ts';
import * as service from '../src/lib/server/workspace-installation-transfer.ts';

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const origin = 'https://example.test';
const original = {memberId:'bootstrap-owner',sessionHash:createToken(),origin};
const recipient = {memberId:createToken(),sessionHash:createToken(),origin};
const observer = {memberId:createToken(),sessionHash:createToken(),origin};
const proof = (actor:typeof original) => ({memberId:actor.memberId,credentialId:actor.memberId,publicKey:'public',origin});

test('migration retains the recovery hash, identity and legacy sign-in on both upgrade and fresh setup', () => {
  for (const previouslyInstalled of [true,false]) {
    using sql = new DatabaseSync(':memory:');
    const setup = "INSERT INTO admin VALUES (1,'old-hash','https://example.test','ja','Asia/Tokyo','JPY','2026-12-01')";
    for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
      if (previouslyInstalled && file.startsWith('0104_')) sql.exec(setup);
      sql.exec(readFileSync(new URL(file,migrations),'utf8'));
    }
    if (!previouslyInstalled) sql.exec(setup);
    assert.ok(sql.prepare("SELECT 1 FROM sqlite_schema WHERE name='workspace_installation_authority'").get(), 'the installation authority is persisted');
    assert.deepEqual({...sql.prepare('SELECT owner_id,access_hash,generation FROM workspace_installation_authority WHERE id=1').get()},
      {owner_id:'bootstrap-owner',access_hash:'old-hash',generation:0});
    assert.equal(sql.prepare('SELECT access_hash FROM admin').get()?.access_hash,'old-hash');
    assert.throws(()=>sql.exec("UPDATE workspace_members SET status='suspended' WHERE id='bootstrap-owner'"));
  }
});

function fixture(sql:DatabaseSync) {
  const db = workspaceInvitationFixture(sql);
  sql.prepare('INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES (?,1,?)').run(original.sessionHash,Date.now()+3_600_000);
  sql.exec("INSERT INTO passkey_accounts VALUES(1,'handle')");
  sql.prepare("INSERT INTO passkeys VALUES (?,1,?,'public',0,'key',0)").run(original.memberId,origin);
  for (const [actor,name] of [[recipient,'Receiver'],[observer,'Observer']] as const) {
    sql.prepare(`INSERT INTO workspace_members(id,display_name,role,status,locale,time_zone,display_currency,created_at)
      VALUES (?,?,'owner','active','ja','Asia/Tokyo','JPY','2026-12-01')`).run(actor.memberId,name);
    sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(actor.sessionHash,actor.memberId,Date.now()+3_600_000);
    sql.prepare(`INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,created_at)
      VALUES (?,?,?,'public',0,0)`).run(actor.memberId,actor.memberId,origin);
  }
  return db;
}

async function propose(db:D1Database) {
  const op = {action:'propose' as const,targetId:recipient.memberId};
  assert.equal(await service.saveInstallationTransferChallenge(db,original,op,'propose'),true);
  const saved = await service.consumeInstallationTransferChallenge(db,original);
  assert.ok(saved);
  assert.equal(await service.finalizeInstallationTransfer(db,original,saved,proof(original)),true);
  const state = await service.readInstallationTransferForOwner(db,recipient.memberId,origin);
  assert.ok(state.pending);
  return state.pending.id;
}

test('only the nominated owner can accept once, rotating custody, both sessions and former owner MCP grants atomically', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const transferId = await propose(db);
  const op = {action:'accept' as const,transferId};
  const replacementHash = createToken();
  for (const actor of [original,observer,{...recipient,sessionHash:observer.sessionHash},{...recipient,origin:'https://wrong.test'}])
    assert.equal(await service.saveInstallationTransferChallenge(db,actor,op,'wrong'),false);
  assert.equal(await service.saveInstallationTransferChallenge(db,recipient,op,'accept'),true);
  const saved = await service.consumeInstallationTransferChallenge(db,recipient);
  assert.ok(saved);
  assert.equal(await service.consumeInstallationTransferChallenge(db,recipient),null);
  assert.deepEqual((await Promise.all([1,2].map(()=>service.finalizeInstallationTransfer(db,recipient,saved,proof(recipient),replacementHash)))).sort(),[false,true]);
  assert.deepEqual({...sql.prepare('SELECT owner_id,access_hash,generation FROM workspace_installation_authority').get()},
    {owner_id:recipient.memberId,access_hash:replacementHash,generation:1});
  assert.equal(sql.prepare('SELECT access_hash FROM admin').get()?.access_hash,'retired');
  assert.equal(sql.prepare('SELECT count(*) AS n FROM sessions').get()?.n,0);
  assert.deepEqual(sql.prepare('SELECT member_id FROM workspace_member_sessions').all().map(row=>row.member_id),[observer.memberId]);
  for (const actor of [original,recipient,observer]) {
    assert.deepEqual({...sql.prepare('SELECT role,status,mcp_grant_epoch,recovery_revision FROM workspace_members WHERE id=?').get(actor.memberId)},
      {role:'owner',status:'active',mcp_grant_epoch:Number(actor===original),recovery_revision:Number(actor!==observer)});
  }
  assert.throws(()=>sql.prepare("UPDATE workspace_members SET role='admin' WHERE id=?").run(recipient.memberId));
  assert.deepEqual(sql.prepare('SELECT action,actor_id,target_id FROM workspace_installation_audit_events ORDER BY action').all().map(row=>[row.action,row.actor_id,row.target_id]),[
    ['ownership.proposed',original.memberId,recipient.memberId],['ownership.transferred',recipient.memberId,original.memberId]
  ]);
});

async function ceremony(db:D1Database, actor:typeof original, operation:service.InstallationTransferOperation) {
  assert.equal(await service.saveInstallationTransferChallenge(db,actor,operation,createToken()),true);
  const challenge = await service.consumeInstallationTransferChallenge(db,actor);
  assert.ok(challenge);
  return challenge;
}

test('canceling a proposal retires earlier competing proposals and previously verified acceptance', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const otherSession = {...original,sessionHash:createToken()};
  sql.prepare('INSERT INTO sessions(token_hash,admin_id,expires_at) VALUES (?,1,?)').run(otherSession.sessionHash,Date.now()+60_000);
  const older = await ceremony(db,otherSession,{action:'propose',targetId:observer.memberId});
  const transferId = await propose(db);
  const accept = await ceremony(db,recipient,{action:'accept',transferId});
  const cancel = await ceremony(db,original,{action:'cancel',transferId});
  assert.equal(await service.finalizeInstallationTransfer(db,original,cancel,proof(original)),true);
  assert.equal(await service.finalizeInstallationTransfer(db,recipient,accept,proof(recipient),createToken()),false);
  assert.equal(await service.finalizeInstallationTransfer(db,otherSession,older,proof(original)),false);
  assert.equal((await service.readInstallationTransferForOwner(db,original.memberId,origin)).pending,null);
  assert.notEqual(await propose(db),transferId);
});

test('acceptance rechecks both exact public credentials, member revisions, recipient session and canonical origin at commit', async () => {
  const changes = [
    (sql:DatabaseSync)=>sql.exec("UPDATE passkeys SET public_key='different'"),
    (sql:DatabaseSync)=>sql.prepare("UPDATE workspace_member_passkeys SET public_key='different' WHERE member_id=?").run(recipient.memberId),
    (sql:DatabaseSync)=>{
      sql.prepare("UPDATE workspace_members SET role='admin' WHERE id=?").run(recipient.memberId);
      sql.prepare("UPDATE workspace_members SET role='owner' WHERE id=?").run(recipient.memberId);
    },
    (sql:DatabaseSync)=>sql.prepare("UPDATE workspace_members SET recovery_revision=recovery_revision+1 WHERE id=?").run(original.memberId),
    (sql:DatabaseSync)=>sql.exec("UPDATE admin SET canonical_origin='https://other.test'"),
    (sql:DatabaseSync)=>sql.prepare('DELETE FROM workspace_member_sessions WHERE member_id=?').run(recipient.memberId)
  ];
  for (const change of changes) {
    using sql = new DatabaseSync(':memory:');
    const db = fixture(sql);
    const transferId = await propose(db);
    const snapshot = await ceremony(db,recipient,{action:'accept',transferId});
    change(sql);
    assert.equal(await service.finalizeInstallationTransfer(db,recipient,snapshot,proof(recipient),createToken()),false);
    assert.equal(sql.prepare('SELECT generation FROM workspace_installation_authority').get()?.generation,0);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_installation_audit_events').get()?.n,1);
  }
});

test('expiry is checked again at the two-minute challenge and thirty-minute proposal deadlines', async () => {
  for (const beforeAccept of [0,1799]) {
    using sql = new DatabaseSync(':memory:');
    const db = fixture(sql);
    let time = Math.floor(Date.now()/1000);
    sql.function('unixepoch',{varargs:true},()=>time);
    const transferId = await propose(db);
    time += beforeAccept;
    const accept = await ceremony(db,recipient,{action:'accept',transferId});
    time += beforeAccept===0 ? 120 : 1;
    assert.equal(await service.finalizeInstallationTransfer(db,recipient,accept,proof(recipient),createToken()),false);
    const state = await service.readInstallationTransferForOwner(db,recipient.memberId,origin);
    assert.equal(state.pending?.id??null,beforeAccept===0 ? transferId : null);
  }
});

test('a failure revoking sessions rolls back custody, hash, member epochs, proposal and audit together', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const transferId = await propose(db);
  const accept = await ceremony(db,recipient,{action:'accept',transferId});
  sql.exec("CREATE TRIGGER fail_revoke BEFORE DELETE ON workspace_member_sessions BEGIN SELECT RAISE(ABORT,'failed revocation'); END");
  await assert.rejects(service.finalizeInstallationTransfer(db,recipient,accept,proof(recipient),createToken()),/failed revocation/);
  assert.equal((await service.readInstallationTransferForOwner(db,original.memberId,origin)).pending?.id,transferId);
  assert.equal(sql.prepare('SELECT access_hash FROM admin').get()?.access_hash,'fixture-hash');
  assert.equal(sql.prepare('SELECT count(*) AS n FROM sessions').get()?.n,1);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_installation_audit_events').get()?.n,1);
  assert.equal(sql.prepare('SELECT sum(mcp_grant_epoch+recovery_revision) AS n FROM workspace_members').get()?.n,0);
});

test('housekeeping expires the single proposal and deletes at most twenty expired challenges and ninety-day audit events per run', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  const transferId = await propose(db);
  await ceremony(db,recipient,{action:'accept',transferId});
  const time = Date.now()+1_800_001;
  for (let i=0; i<25; i++) {
    sql.prepare(`INSERT INTO workspace_installation_challenges SELECT ?,actor_id,origin,action,transfer_id,target_id,
      generation,from_epoch,target_epoch,from_revision,target_revision,challenge,0,? FROM workspace_installation_challenges
      WHERE session_hash=?`).run(createToken(),i,recipient.sessionHash);
    sql.prepare(`INSERT INTO workspace_installation_audit_events VALUES (?,'bootstrap-owner','ownership.proposed',?,NULL,'success',?)`)
      .run(createToken(),recipient.memberId,time-90*86_400_000-i);
  }
  const count = (table:string)=>sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
  await db.batch(service.installationTransferCleanup(db,time));
  assert.equal(count('workspace_installation_transfers'),0);
  assert.equal(count('workspace_installation_challenges'),6);
  assert.equal(count('workspace_installation_audit_events'),6);
  await db.batch(service.installationTransferCleanup(db,time));
  assert.equal(count('workspace_installation_challenges'),0);
  assert.equal(count('workspace_installation_audit_events'),1);
});

test('later transfers support ordinary owner pairs and a return to the original member without reactivating the legacy key', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  for (const [from,to] of [[original,recipient],[recipient,observer],[observer,original]]) {
    const proposal = await ceremony(db,from,{action:'propose',targetId:to.memberId});
    assert.ok(await service.finalizeInstallationTransfer(db,from,proposal,proof(from)));
    const state = await service.readInstallationTransferForOwner(db,to.memberId,origin);
    assert.ok(state.pending);
    const accepted = await ceremony(db,to,{action:'accept',transferId:state.pending.id});
    assert.ok(await service.finalizeInstallationTransfer(db,to,accepted,proof(to),createToken()));
    for (const actor of [from,to]) {
      if (actor===original) sql.prepare(`INSERT INTO sessions(token_hash,admin_id,expires_at,installation_generation)
        SELECT ?,1,?,generation FROM workspace_installation_authority WHERE id=1`).run(actor.sessionHash,Date.now()+60_000);
      else sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(actor.sessionHash,actor.memberId,Date.now()+60_000);
    }
  }
  assert.equal(sql.prepare('SELECT access_hash FROM admin').get()?.access_hash,'retired');
  assert.deepEqual({...sql.prepare('SELECT owner_id,generation FROM workspace_installation_authority').get()},
    {owner_id:original.memberId,generation:3});
  assert.equal(sql.prepare('SELECT count(*) AS n FROM workspace_members WHERE mcp_grant_epoch=1').get()?.n,3);
});

test('nomination candidates have active ownership and a canonical credential, and pending nominations are private to the two parties', async () => {
  using sql = new DatabaseSync(':memory:');
  const db = fixture(sql);
  sql.prepare("UPDATE workspace_member_passkeys SET origin='https://other.test' WHERE member_id=?").run(observer.memberId);
  const state = await service.readInstallationTransferForOwner(db,original.memberId,origin);
  assert.deepEqual(state.candidates.map(c=>c.id),[recipient.memberId]);
  for (const targetId of [original.memberId,observer.memberId])
    assert.equal(await service.saveInstallationTransferChallenge(db,original,{action:'propose',targetId},'bad'),false);
  const transferId = await propose(db);
  assert.equal((await service.readInstallationTransferForOwner(db,recipient.memberId,origin)).pending?.id,transferId);
  assert.equal((await service.readInstallationTransferForOwner(db,observer.memberId,origin)).pending,null);
  sql.prepare("UPDATE workspace_members SET role='viewer' WHERE id=?").run(recipient.memberId);
  assert.deepEqual(await service.readInstallationTransferForOwner(db,recipient.memberId,origin),
    {custodianId:null,custodianName:null,candidates:[],pending:null});
});
