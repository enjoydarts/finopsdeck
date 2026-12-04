import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { Cookies } from '@sveltejs/kit';
import { createToken, digestToken } from '../../../packages/core/src/security.ts';
import { bootstrapMemberId, startPasskeySession } from '../src/lib/server/auth.ts';
import {
  beginPasskeyLogin, beginRegistration, finishPasskeyLogin, finishRegistration, hasPasskey, listPasskeys, removePasskey,
  passkeyRegistrationOptions, verifyPasskeyRegistration
} from '../src/lib/server/passkeys.ts';
import { passkeyBody } from '../src/lib/server/passkeys-request.ts';
import { authenticator } from './webauthn-fixture.ts';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sqlite.exec(`INSERT INTO admin(id, access_hash, canonical_origin, locale, time_zone, display_currency, created_at)
    VALUES (1, 'hash', 'https://example.test', 'en', 'UTC', 'USD', 'today')`);
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...args: SQLInputValue[]) => prepare(sql, args),
      all: async () => ({ results: statement.all(...args) }),
      first: async (key?: string) => {
        const row = statement.get(...args);
        return key ? row?.[key] ?? null : row ?? null;
      },
      run: async () => ({ meta: statement.run(...args) })
    };
  }
  const db = { prepare, batch: (statements: ReturnType<typeof prepare>[]) => Promise.all(statements.map((statement) => statement.run())) };
  return { db: db as unknown as D1Database, sqlite };
}

const origin = 'https://example.test';
const rpID = new URL(origin).hostname;

test('access-key enrollment, browser-bound sign-in, replay protection and revocation use the real WebAuthn verifier', async (t) => {
  const { db, sqlite } = database();
  t.after(() => sqlite.close());
  const key = authenticator(origin);
  const password = createToken();
  const accessHash = await digestToken(password);
  const session = createToken();
  sqlite.prepare('INSERT INTO sessions (token_hash,admin_id,expires_at) VALUES (?,1,?)')
    .run(await digestToken(session),Date.now()+60_000);
  const enroll = () => beginRegistration(db, origin, session, password, accessHash, 'Laptop');
  assert.equal(await hasPasskey(db, origin), false);
  assert.equal(await beginRegistration(db, origin, session, createToken(), accessHash, 'Laptop'), null);
  assert.equal(await beginRegistration(db, origin, null, password, accessHash, 'Laptop'), null);
  const reg = await enroll();
  assert.ok(reg);
  assert.equal(reg.rp.id, rpID);
  assert.equal(reg.authenticatorSelection?.userVerification, 'required');
  assert.equal(reg.authenticatorSelection?.residentKey, 'required');
  const credential = key.register(reg.challenge);
  assert.equal(await finishRegistration(db, origin, createToken(), credential), false);
  assert.equal(await finishRegistration(db, origin, session, credential), true);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM workspace_passkey_audit_events WHERE action='passkey.added'").get()?.n,1);
  assert.equal(await finishRegistration(db, origin, session, credential), false);
  const second = await enroll();
  assert.ok(second);
  assert.deepEqual(second.excludeCredentials?.map(({ id }) => id), [key.id]);
  assert.equal(await finishRegistration(db, origin, session, key.register(second.challenge)), false);
  assert.equal((await listPasskeys(db, origin))[0]?.label, 'Laptop');
  const login = () => beginPasskeyLogin(db, origin);
  // Synced passkeys can report zero for every assertion. Each use still needs its own challenge.
  for (let count = 0; count < 2; count++) {
    const fresh = await login();
    const proof = await finishPasskeyLogin(db,origin,fresh.binding,key.authenticate(fresh.options.challenge,reg.user.id,0));
    assert.equal(proof?.memberId,bootstrapMemberId);
  }
  const invalidSignature = await login();
  const changed = key.authenticate(invalidSignature.options.challenge, reg.user.id, 1);
  changed.response.signature = randomBytes(64).toString('base64url');
  assert.equal(await finishPasskeyLogin(db, origin, invalidSignature.binding, changed), null);
  const { options, binding } = await login();
  assert.equal(options.rpId, rpID);
  assert.equal(options.userVerification, 'required');
  assert.equal(options.allowCredentials?.length ?? 0, 0);
  const signed = key.authenticate(options.challenge, reg.user.id, 1);
  assert.equal(await finishPasskeyLogin(db, origin, session, signed), null);
  assert.equal(await finishPasskeyLogin(db, 'https://other.example.test', binding, signed), null);
  assert.equal((await finishPasskeyLogin(db,origin,binding,signed))?.memberId,bootstrapMemberId);
  assert.equal(await finishPasskeyLogin(db, origin, binding, signed), null);
  for (const bad of [{ counter: 1 }, { user: createToken() }, { flags: 1 }, { origin: 'https://other.example.test' }, { rpID: 'other.example.test' }]) {
    const attempt = await login();
    const response = key.authenticate(attempt.options.challenge, bad.user ?? reg.user.id, bad.counter ?? 2, bad);
    assert.equal(await finishPasskeyLogin(db, origin, attempt.binding, response), null);
  }
  const expired = await login();
  sqlite.exec('UPDATE passkey_challenges SET expires_at = 0');
  assert.equal(await finishPasskeyLogin(db, origin, expired.binding, key.authenticate(expired.options.challenge, reg.user.id, 2)), null);
  const pending = await login();
  assert.equal(await removePasskey(db, origin, key.id, createToken(), accessHash, session), false);
  assert.equal(await removePasskey(db, origin, key.id, password, accessHash, createToken()), false);
  assert.equal(await removePasskey(db, origin, key.id, password, accessHash, session), true);
  const audit = sqlite.prepare('SELECT actor_id,action,target_id FROM workspace_passkey_audit_events ORDER BY created_at').all()
    .map(row=>({...row}));
  assert.deepEqual(audit,[
    {actor_id:bootstrapMemberId,action:'passkey.added',target_id:bootstrapMemberId},
    {actor_id:bootstrapMemberId,action:'passkey.removed',target_id:bootstrapMemberId}
  ]);
  assert.equal(await finishPasskeyLogin(db, origin, pending.binding, key.authenticate(pending.options.challenge, reg.user.id, 2)), null);
  assert.equal(await hasPasskey(db, origin), false);
});

test('a verified passkey can issue a session only while that exact key remains registered', async (t) => {
  const {db,sqlite} = database();
  t.after(()=>sqlite.close());
  const id = createToken();
  sqlite.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
    VALUES (?,'viewer','active','en','UTC','USD','today')`).run(id);
  const authenticatorKey = authenticator(origin);
  const registration = await passkeyRegistrationOptions(origin,{id,displayName:'Member fixture'});
  const credential = await verifyPasskeyRegistration(origin,registration.challenge,authenticatorKey.register(registration.challenge));
  assert.ok(credential);
  sqlite.prepare(`INSERT INTO workspace_member_passkeys(id,member_id,origin,public_key,sign_count,created_at)
    VALUES (?,?,?,?,0,0)`).run(credential.id,id,origin,credential.publicKey);
  const {options,binding} = await beginPasskeyLogin(db,origin);
  const proof = await finishPasskeyLogin(db,origin,binding,authenticatorKey.authenticate(options.challenge,id,1));
  assert.equal(proof?.memberId,id);
  assert.ok(proof);
  let cookie: string | undefined;
  const cookies = {set: (_name: string,value: string) => {cookie=value;}} as Cookies;
  assert.equal(await startPasskeySession(db,cookies,true,proof),true);
  assert.ok(cookie);
  const firstCookie = cookie;
  sqlite.prepare('UPDATE workspace_member_passkeys SET public_key=? WHERE id=?').run('replacement',credential.id);
  assert.equal(await startPasskeySession(db,cookies,true,proof),false);
  sqlite.prepare('DELETE FROM workspace_member_passkeys WHERE id=?').run(credential.id);
  assert.equal(await startPasskeySession(db,cookies,true,proof),false);
  assert.equal(cookie,firstCookie);
});

test('passkey ceremony requests require size-limited JSON objects', async () => {
  const request = (value: string, contentType = 'application/json') => new Request(origin, {
    method: 'POST', headers: { 'content-type': contentType }, body: value
  });
  assert.deepEqual(await passkeyBody(request('{"step":"options"}')), { step: 'options' });
  for (const bad of [request('[]'), request('null'), request('{'), request('{}', 'text/plain'), request(JSON.stringify({ padding: 'a'.repeat(32768) }))]) {
    assert.equal(await passkeyBody(bad), null);
  }
});
