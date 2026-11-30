import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, digestToken, decryptCredentials } from '../../../packages/core/src/security.ts';
import {
  beginDigitalOcean,
  finishDigitalOcean,
  refreshDigitalOcean,
  ReauthorizationRequired
} from '../src/lib/server/digitalocean-oauth.ts';
import {
  issuer,
  resource,
  scope,
  tokenEndpoint,
  registrationEndpoint,
  authorizeEndpoint,
  issuerMetadata,
  resourceMetadata
} from '../src/lib/server/digitalocean-http.ts';

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of ['0001_initial.sql', '0010_outbound_oauth.sql'])
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + file, import.meta.url), 'utf8'));
  const origin = 'https://example.test';
  sqlite.prepare("INSERT INTO admin VALUES (1,'hash',?,'en','UTC','USD','today')").run(origin);
  const session = createToken();
  sqlite.prepare('INSERT INTO sessions VALUES (?,1,?)').run(await digestToken(session), Date.now() + 60_000);
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(sql);
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      first: async (key?: string) => {
        const row = stmt.get(...args);
        return key ? (row?.[key] ?? null) : (row ?? null);
      },
      run: async () => ({ meta: stmt.run(...args) })
    };
  }
  const key = createToken();
  const env = {
    DB: { prepare, batch: async (stmts: ReturnType<typeof prepare>[]) => Promise.all(stmts.map((s) => s.run())) },
    DATA_ENCRYPTION_KEY_V1: key
  } as unknown as Env;
  let registrations = 0;
  let exchanges = 0;
  let refreshes = 0;
  let challenge = '';
  let scopeGranted = scope;
  let teamId = crypto.randomUUID();
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, 'manual');
    if (url === resourceMetadata)
      return Response.json({ resource, authorization_servers: [issuer], scopes_supported: [scope] });
    if (url === issuerMetadata)
      return Response.json({
        issuer,
        authorization_endpoint: authorizeEndpoint,
        token_endpoint: tokenEndpoint,
        registration_endpoint: registrationEndpoint,
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none']
      });
    if (url === registrationEndpoint) {
      registrations++;
      return Response.json({
        client_id: 'public-demo',
        token_endpoint_auth_method: 'none',
        redirect_uris: [origin + '/oauth/callback/digitalocean'],
        registration_access_token: 'demo-client-management-token',
        registration_client_uri: registrationEndpoint + '/public-demo'
      });
    }
    assert.equal(url, tokenEndpoint);
    const form = new URLSearchParams(String(init?.body));
    assert.equal(form.get('resource'), resource);
    if (form.get('grant_type') === 'authorization_code') {
      assert.equal(await digestToken(form.get('code_verifier')!), challenge);
      exchanges++;
    } else {
      assert.equal(form.get('refresh_token'), 'refresh1');
      refreshes++;
    }
    return Response.json({
      token_type: 'Bearer',
      scope: scopeGranted,
      info: { team_uuid: teamId },
      access_token: refreshes ? 'access2' : 'access1',
      refresh_token: refreshes ? 'refresh2' : 'refresh1',
      expires_in: 3600
    });
  };
  async function start(id?: string) {
    const url = new URL(await beginDigitalOcean(env, session, origin, 'Dev', id, fetcher));
    assert.equal(url.origin + url.pathname, authorizeEndpoint);
    assert.equal(url.searchParams.get('resource'), resource);
    assert.equal(url.searchParams.get('scope'), scope);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    challenge = url.searchParams.get('code_challenge')!;
    const cb = new URL(url.searchParams.get('redirect_uri')!);
    cb.search = new URLSearchParams({ state: url.searchParams.get('state')!, code: 'code' }).toString();
    return cb;
  }
  return {
    sqlite,
    env,
    key,
    session,
    start,
    fetcher,
    changeTeam: () => {
      teamId = crypto.randomUUID();
    },
    setScope: (s: string) => {
      scopeGranted = s;
    },
    counts: () => [registrations, exchanges, refreshes]
  };
}
test('session, exact redirect, issuer, single-use state and S256 bind DCR to one account connection', async () => {
  const f = await fixture();
  const callback = await f.start();
  const other = new URL(callback);
  other.hostname = 'wrong.test';
  await assert.rejects(finishDigitalOcean(f.env, f.session, other, f.fetcher));
  await assert.rejects(finishDigitalOcean(f.env, createToken(), callback, f.fetcher));
  const mixup = new URL(callback);
  mixup.searchParams.set('iss', 'https://wrong.test');
  await assert.rejects(finishDigitalOcean(f.env, f.session, mixup, f.fetcher));
  const id = await finishDigitalOcean(f.env, f.session, callback, f.fetcher);
  assert.ok(id);
  await assert.rejects(finishDigitalOcean(f.env, f.session, callback, f.fetcher));
  await f.start();
  assert.deepEqual(f.counts(), [1, 1, 0]);
  const ciphertext = String(
    f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)!.encrypted
  );
  assert.ok(!ciphertext.includes('access1'));
  const old = await decryptCredentials(f.key, id, ciphertext);
  const attempts = await Promise.allSettled(
    [1, 2].map(() => refreshDigitalOcean(f.env, id, ciphertext, old, f.fetcher))
  );
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
  assert.deepEqual(f.counts(), [1, 1, 1]);
  const current = await decryptCredentials(
    f.key,
    id,
    String(f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)!.encrypted)
  );
  assert.equal(current.accessToken, 'access2');
  assert.equal(current.refreshToken, 'refresh2');
});
test('expired state, denied consent, and overly broad token grants cannot create connections', async () => {
  const f = await fixture();
  const expired = await f.start();
  f.sqlite.exec('UPDATE outbound_oauth_attempts SET expires_at=0');
  await assert.rejects(finishDigitalOcean(f.env, f.session, expired, f.fetcher));
  const denied = await f.start();
  denied.searchParams.delete('code');
  denied.searchParams.set('error', 'access_denied');
  assert.equal(await finishDigitalOcean(f.env, f.session, denied, f.fetcher), null);
  const broad = await f.start();
  f.setScope('billing:read ssh_key:delete');
  await assert.rejects(finishDigitalOcean(f.env, f.session, broad, f.fetcher));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM connections').get()!.n, 0);
});

test('a rotated refresh token with an ambiguous network result is never spent again', async () => {
  const f = await fixture();
  const id = (await finishDigitalOcean(f.env, f.session, await f.start(), f.fetcher))!;
  const ciphertext = String(
    f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)!.encrypted
  );
  const grant = await decryptCredentials(f.key, id, ciphertext);
  let attempts = 0;
  const uncertain: typeof fetch = async () => {
    attempts++;
    throw Error('network failure');
  };
  await assert.rejects(refreshDigitalOcean(f.env, id, ciphertext, grant, uncertain), ReauthorizationRequired);
  await assert.rejects(refreshDigitalOcean(f.env, id, ciphertext, grant, uncertain), ReauthorizationRequired);
  assert.equal(attempts, 1);
  const reconnected = await finishDigitalOcean(f.env, f.session, await f.start(id), f.fetcher);
  assert.equal(reconnected, id);
  assert.equal(f.sqlite.prepare('SELECT generation FROM connections WHERE id=?').get(id)!.generation, 1);
  assert.equal(
    f.sqlite.prepare('SELECT reauthorize FROM outbound_oauth_grants WHERE connection_id=?').get(id)!.reauthorize,
    0
  );
});

test('authorization discovery rejects an unrecognized resource, issuer or registration endpoint', async () => {
  const f = await fixture();
  for (const altered of ['resource', 'issuer', 'registration_endpoint']) {
    const urls: string[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      urls.push(String(url));
      const res = await f.fetcher(url, init);
      const meta = (await res.json()) as Record<string, unknown>;
      if (Object.hasOwn(meta, altered)) meta[altered] = 'https://unreviewed.test';
      return Response.json(meta);
    };
    await assert.rejects(beginDigitalOcean(f.env, f.session, 'https://example.test', 'Dev', undefined, fetcher));
    assert.ok(urls.every((u) => [resourceMetadata, issuerMetadata].includes(u)));
  }
});

test('disconnecting during reauthorization cannot resurrect a deleted account', async () => {
  const f = await fixture();
  const id = (await finishDigitalOcean(f.env, f.session, await f.start(), f.fetcher))!;
  const callback = await f.start(id);
  f.sqlite.prepare('DELETE FROM connections WHERE id=?').run(id);
  await assert.rejects(finishDigitalOcean(f.env, f.session, callback, f.fetcher));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM connections').get()!.n, 0);
});

test('consent to a different billing team leaves the original connection history bound to its team', async () => {
  const f = await fixture();
  const id = (await finishDigitalOcean(f.env, f.session, await f.start(), f.fetcher))!;
  const ciphertext = f.sqlite
    .prepare('SELECT encrypted FROM credentials WHERE connection_id=?')
    .get(id)!.encrypted;
  const callback = await f.start(id);
  f.changeTeam();
  await assert.rejects(finishDigitalOcean(f.env, f.session, callback, f.fetcher));
  assert.equal(
    f.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)!.encrypted,
    ciphertext
  );
});
