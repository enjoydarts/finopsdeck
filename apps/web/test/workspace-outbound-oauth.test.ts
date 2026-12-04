import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, digestToken } from '../../../packages/core/src/security.ts';
import { beginOAuthAttempt, consumeOAuthAttempt, saveOAuthGrant } from '../src/lib/server/outbound-oauth-store.ts';
import { workspaceInvitationFixture } from './workspace-invitation-fixture.ts';

const provider = { id:'bitly', issuer:'https://bitly.example', name:'Bitly' } as const;
const origin = 'https://example.test';

function fixture(sql: DatabaseSync) {
  const env = { DB:workspaceInvitationFixture(sql), DATA_ENCRYPTION_KEY_V1:createToken() } as Env;
  const member = (role: 'owner' | 'admin') => {
    const id = createToken();
    sql.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
      VALUES (?,?,'active','en','UTC','USD','2026-12-01')`).run(id,role);
    return id;
  };
  const login = async (id: string, until = Date.now()+90_000) => {
    const token = createToken();
    sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)').run(await digestToken(token),id,until);
    return token;
  };
  const begin = async (token: string, reconnectId?: string, client = async () => 'fixture-client') => {
    const attempt = await beginOAuthAttempt(provider,env,token,origin,'Billing',reconnectId,client);
    return new URL(attempt.redirect_uri+'?'+new URLSearchParams({state:attempt.state,code:'code'}));
  };
  const consume = (token: string, callback: URL) => consumeOAuthAttempt(provider,env,token,callback,false);
  return { env, member, login, begin, consume };
}

test('a provider grant can be saved only through the initiating owner browser session', async () => {
  using sql = new DatabaseSync(':memory:');
  const f = fixture(sql);
  const owner = f.member('owner');
  const session = await f.login(owner);
  const callback = await f.begin(session);
  await assert.rejects(f.consume(await f.login(owner),callback));
  await assert.rejects(f.consume(await f.login(f.member('owner')),callback));
  const accepted = await f.consume(session,callback);
  assert.ok(accepted);
  await assert.rejects(f.consume(session,callback));
  const id = await saveOAuthGrant(f.env,provider,accepted.attempt,{account:'example'});
  assert.equal(sql.prepare('SELECT label FROM connections WHERE id=?').get(id)?.label,'Billing');
});

test('a non-owner or expired session cannot invoke a provider client registration', async () => {
  using sql = new DatabaseSync(':memory:');
  const f = fixture(sql);
  let calls = 0;
  const client = async () => { calls++; return 'fixture-client'; };
  await assert.rejects(f.begin(await f.login(f.member('admin')),undefined,client));
  await assert.rejects(f.begin(await f.login(f.member('owner'),Date.now()-1),undefined,client));
  assert.equal(calls,0);
});

test('a pending provider grant stays invalid after ownership is removed and restored', async () => {
  using sql = new DatabaseSync(':memory:');
  const f = fixture(sql);
  const owner = f.member('owner');
  const session = await f.login(owner);
  const callback = await f.begin(session);
  sql.prepare("UPDATE workspace_members SET role='admin' WHERE id=?").run(owner);
  await assert.rejects(f.consume(session,callback));
  sql.prepare("UPDATE workspace_members SET role='owner' WHERE id=?").run(owner);
  await assert.rejects(f.consume(session,callback));
  assert.ok(await f.consume(session,await f.begin(session)));
});

test('resuming after logout leaves an existing provider grant intact', async () => {
  using sql = new DatabaseSync(':memory:');
  const f = fixture(sql);
  const session = await f.login(f.member('owner'));
  const start = await f.consume(session,await f.begin(session));
  assert.ok(start);
  const id = await saveOAuthGrant(f.env,provider,start.attempt,{account:'example',accessToken:'previous'});
  const observe = () => sql.prepare(`SELECT encrypted,generation,version FROM credentials
    JOIN connections ON connections.id=connection_id JOIN outbound_oauth_grants USING(connection_id)
    WHERE connection_id=?`).get(id);
  const previous = observe();
  const renewed = await f.consume(session,await f.begin(session,id));
  assert.ok(renewed);
  sql.prepare('DELETE FROM workspace_member_sessions WHERE token_hash=?').run(await digestToken(session));
  await assert.rejects(saveOAuthGrant(f.env,provider,renewed.attempt,{account:'example',accessToken:'replacement'}));
  assert.deepEqual(observe(),previous);
});

test('an upgrade preserves pending bootstrap authorization and the old Worker can still write and clear it', () => {
  using sql = new DatabaseSync(':memory:');
  const migrate = (name: string) => sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name,import.meta.url),'utf8'));
  for (const migration of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql']) migrate(migration);
  sql.prepare("INSERT INTO admin VALUES (1,'fixture-hash',?,'en','UTC','USD','today')").run(origin);
  const expiry = Date.now()+90_000;
  sql.prepare('INSERT INTO sessions VALUES (\'old-session\',1,?)').run(expiry);
  const insertLegacyAttempt = (state: string) => sql.prepare(`INSERT INTO outbound_oauth_attempts
    (state_hash,session_hash,connection_id,expected_generation,label,issuer,redirect_uri,encrypted,expires_at)
    SELECT ?,token_hash,'connection',NULL,'Billing',?,?,'encrypted-before-deploy',? FROM sessions WHERE token_hash='old-session'
    ON CONFLICT(session_hash,connection_id) DO UPDATE SET state_hash=excluded.state_hash,expires_at=excluded.expires_at`)
    .run(state,provider.issuer,origin+'/oauth/callback/bitly',expiry);
  insertLegacyAttempt('original-state');
  migrate('0103_workspace_outbound_oauth.sql');
  const saved = sql.prepare('SELECT state_hash,owner_id,owner_epoch,encrypted FROM outbound_oauth_attempts');
  assert.deepEqual({...saved.get()},{state_hash:'original-state',owner_id:'bootstrap-owner',owner_epoch:0,encrypted:'encrypted-before-deploy'});
  insertLegacyAttempt('new-state');
  assert.equal(saved.get()?.state_hash,'new-state');
  sql.exec("DELETE FROM sessions WHERE token_hash='old-session'");
  assert.equal(saved.get(),undefined);
});
