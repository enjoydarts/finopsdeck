import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { createToken, digestToken } from '../../../packages/core/src/security.ts';
import {
  beginPasskeyLogin, beginRegistration, finishPasskeyLogin, finishRegistration, hasPasskey, listPasskeys, removePasskey
} from '../src/lib/server/passkeys.ts';
import { passkeyBody } from '../src/lib/server/passkeys-request.ts';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of ['0001_initial.sql', '0004_passkeys.sql']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + migration, import.meta.url), 'utf8'));
  }
  sqlite.exec("INSERT INTO admin VALUES (1, 'hash', 'https://example.test', 'en', 'UTC', 'USD', 'today')");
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
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest();

function authenticator() {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = keys.publicKey.export({ format: 'jwk' });
  const coseKey = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')]
  ]));
  const credentialID = randomBytes(32);
  const id = credentialID.toString('base64url');
  function authData(flags: number, counter: number, rp = rpID) {
    const suffix = Buffer.alloc(5);
    suffix[0] = flags;
    suffix.writeUInt32BE(counter, 1);
    return Buffer.concat([hash(rp), suffix]);
  }
  return {
    id,
    register(challenge: string) {
      const credentialLength = Buffer.alloc(2);
      credentialLength.writeUInt16BE(credentialID.length);
      const auth = Buffer.concat([authData(0x45, 0), Buffer.alloc(16), credentialLength, credentialID, coseKey]);
      const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, string>>([
        ['fmt', 'none'], ['attStmt', new Map()], ['authData', auth]
      ]));
      return {
        id, rawId: id, type: 'public-key',
        response: {
          clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', origin, challenge })).toString('base64url'),
          attestationObject: Buffer.from(attestation).toString('base64url')
        }
      };
    },
    authenticate(challenge: string, userHandle: string, counter: number, options: { origin?: string; flags?: number; rpID?: string } = {}) {
      const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin: options.origin ?? origin, challenge }));
      const auth = authData(options.flags ?? 5, counter, options.rpID);
      const signature = sign('sha256', Buffer.concat([auth, hash(client)]), keys.privateKey);
      return {
        id, rawId: id, type: 'public-key',
        response: {
          userHandle, clientDataJSON: client.toString('base64url'), authenticatorData: auth.toString('base64url'),
          signature: signature.toString('base64url')
        }
      };
    }
  };
}

test('access-key enrollment, browser-bound sign-in, replay protection and revocation use the real WebAuthn verifier', async (t) => {
  const { db, sqlite } = database();
  t.after(() => sqlite.close());
  const key = authenticator();
  const password = createToken();
  const accessHash = await digestToken(password);
  const session = createToken();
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
    assert.equal(await finishPasskeyLogin(db, origin, fresh.binding, key.authenticate(fresh.options.challenge, reg.user.id, 0)), true);
  }
  const invalidSignature = await login();
  const changed = key.authenticate(invalidSignature.options.challenge, reg.user.id, 1);
  changed.response.signature = randomBytes(64).toString('base64url');
  assert.equal(await finishPasskeyLogin(db, origin, invalidSignature.binding, changed), false);
  const { options, binding } = await login();
  assert.equal(options.rpId, rpID);
  assert.equal(options.userVerification, 'required');
  assert.equal(options.allowCredentials?.length ?? 0, 0);
  const signed = key.authenticate(options.challenge, reg.user.id, 1);
  assert.equal(await finishPasskeyLogin(db, origin, session, signed), false);
  assert.equal(await finishPasskeyLogin(db, 'https://other.example.test', binding, signed), false);
  assert.equal(await finishPasskeyLogin(db, origin, binding, signed), true);
  assert.equal(await finishPasskeyLogin(db, origin, binding, signed), false);
  for (const bad of [{ counter: 1 }, { user: createToken() }, { flags: 1 }, { origin: 'https://other.example.test' }, { rpID: 'other.example.test' }]) {
    const attempt = await login();
    const response = key.authenticate(attempt.options.challenge, bad.user ?? reg.user.id, bad.counter ?? 2, bad);
    assert.equal(await finishPasskeyLogin(db, origin, attempt.binding, response), false);
  }
  const expired = await login();
  sqlite.exec('UPDATE passkey_challenges SET expires_at = 0');
  assert.equal(await finishPasskeyLogin(db, origin, expired.binding, key.authenticate(expired.options.challenge, reg.user.id, 2)), false);
  const pending = await login();
  assert.equal(await removePasskey(db, origin, key.id, createToken(), accessHash), false);
  assert.equal(await removePasskey(db, origin, key.id, password, accessHash), true);
  assert.equal(await finishPasskeyLogin(db, origin, pending.binding, key.authenticate(pending.options.challenge, reg.user.id, 2)), false);
  assert.equal(await hasPasskey(db, origin), false);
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
