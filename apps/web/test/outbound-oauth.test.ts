import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, digestToken, decryptCredentials } from '../../../packages/core/src/security.ts';
import { beginBird, finishBird, collectBirdOAuth, birdIssuer, revokeBird } from '../src/lib/server/bird-oauth.ts';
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

async function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql','0103_workspace_outbound_oauth.sql'])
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
  return { sqlite, env, key, session, origin };
}

async function fixture() {
  const { sqlite, env, key, session, origin } = await database();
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

async function birdFixture() {
  const db = await database();
  const billing = 'org:billing:read';
  const redirect = db.origin + '/oauth/callback/bird';
  const mcp = 'https://mcp.bird.com';
  const oauth = birdIssuer + '/v1/oauth/';
  const receipt = new Date().toISOString();
  let challenge = '';
  let exchanges = 0;
  let registrations = 0;
  let refreshes = 0;
  let revoked = '';
  let walletCalls = 0;
  let settings = {
    scope: billing, region: 'eu1', wallet: 'wal_01krdgeqcxet5s7t44vh8rt9mg', walletStatus: 200, uncertain: false
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    assert.equal(init?.redirect, 'manual');
    if (url === mcp + '/.well-known/oauth-protected-resource')
      return Response.json({ resource: mcp, authorization_servers: [birdIssuer] });
    if (url === birdIssuer + '/.well-known/oauth-authorization-server')
      return Response.json({issuer: birdIssuer, authorization_endpoint: oauth + 'authorize',
        registration_endpoint: oauth + 'register', token_endpoint: oauth + 'token', revocation_endpoint: oauth + 'revoke',
        scopes_supported: [billing], grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true});
    if (url === oauth + 'register') {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.token_endpoint_auth_method, 'none');
      assert.deepEqual(body.redirect_uris, [redirect]);
      registrations++;
      return Response.json({...body, client_id: 'public-bird'});
    }
    const form = new URLSearchParams(String(init?.body));
    if (url === oauth + 'revoke') {
      assert.equal(form.get('client_id'), 'public-bird');
      assert.equal(form.get('token_type_hint'), 'refresh_token');
      revoked = form.get('token')!;
      return new Response(null);
    }
    if (url === oauth + 'token') {
      assert.equal(form.get('client_id'), 'public-bird');
      assert.equal(form.has('client_secret'), false);
      if (form.get('grant_type') === 'authorization_code') {
        assert.equal(form.get('redirect_uri'), redirect);
        assert.equal(await digestToken(form.get('code_verifier')!), challenge);
        exchanges++;
      } else {
        assert.equal(form.get('grant_type'), 'refresh_token');
        assert.equal(form.get('refresh_token'), 'refresh-' + refreshes);
        refreshes++;
        if (settings.uncertain) throw Error('network failure');
      }
      return Response.json({scope: settings.scope, token_type: 'Bearer', expires_in: 3600,
        access_token: 'bt_' + settings.region + '_fixture' + refreshes, refresh_token: 'refresh-' + refreshes});
    }
    assert.equal(url, 'https://' + settings.region + '.platform.bird.com/v1/organization/billing/wallets');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer bt_' + settings.region + '_fixture' + refreshes);
    walletCalls++;
    if (settings.walletStatus !== 200) return new Response(null, {status: settings.walletStatus});
    return Response.json({data: [{id: settings.wallet, currency_code: 'EUR', balance: '12.003', settled_balance: '12.003',
      renewal_reserved: '0', renewal_required: '0', collection_status: 'none', collection_renewal: '0',
      collection_required: '0', collection_usage_buffer: '0', collection_deficit: '0', credit_limit: '0'}]});
  };
  async function start(id?: string) {
    const url = new URL(await beginBird(db.env, db.session, db.origin, 'Test', id, fetcher));
    assert.equal(url.origin + url.pathname, oauth + 'authorize');
    assert.equal(url.searchParams.get('scope'), billing);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    challenge = url.searchParams.get('code_challenge')!;
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({state: url.searchParams.get('state')!, code: 'fixture', iss: birdIssuer}).toString();
    return callback;
  }
  async function stored(id: string) {
    const ciphertext = String(db.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)!.encrypted);
    assert.ok(!ciphertext.includes('refresh-'));
    return {ciphertext, values: await decryptCredentials(db.key, id, ciphertext)};
  }
  return {...db, receipt, fetcher, start, stored, update: (s: Partial<typeof settings>) => {settings = {...settings, ...s};},
    counts: () => ({exchanges, registrations, refreshes, revoked, walletCalls})};
}

test('Bird requires its issuer, exact redirect, session and single-use state; DCR is reusable for the same callback', async () => {
  const f = await birdFixture(), callback = await f.start();
  for (const alter of [(url: URL) => url.searchParams.delete('iss'),
    (url: URL) => url.searchParams.set('iss', 'https://wrong.test'),
    (url: URL) => url.searchParams.append('code', 'another'),
    (url: URL) => {url.hostname = 'wrong.test';}]) {
    const wrong = new URL(callback);
    alter(wrong);
    await assert.rejects(finishBird(f.env, f.session, wrong, f.fetcher));
  }
  await assert.rejects(finishBird(f.env, createToken(), callback, f.fetcher));
  assert.equal(f.counts().exchanges, 0);
  const id = await finishBird(f.env, f.session, callback, f.fetcher);
  assert.ok(id);
  await assert.rejects(finishBird(f.env, f.session, callback, f.fetcher));
  const denied = await f.start();
  denied.searchParams.delete('code');
  denied.searchParams.set('error', 'access_denied');
  assert.equal(await finishBird(f.env, f.session, denied, f.fetcher), null);
  assert.equal(f.counts().registrations, 1);
  const {values, ciphertext} = await f.stored(id);
  assert.equal(values.account, 'eu1/wal_01krdgeqcxet5s7t44vh8rt9mg');
  const page = await collectBirdOAuth(f.env, id, ciphertext, values, f.receipt, f.fetcher);
  assert.equal(page.observations.find(o => o.metricId === 'bird.wallet_balance')?.value, '12.003');
});

test('Bird serializes rotating refresh tokens, rejects a changed region and revokes failed grants', async () => {
  const f = await birdFixture();
  const id = (await finishBird(f.env, f.session, await f.start(), f.fetcher))!;
  const {values, ciphertext} = await f.stored(id);
  const expired = {...values, expiresAt: '0'};
  const attempts = await Promise.allSettled([1,2].map(() => collectBirdOAuth(f.env, id, ciphertext, expired, f.receipt, f.fetcher)));
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.counts().refreshes, 1);
  const next = await f.stored(id);
  assert.equal(next.values.refreshToken, 'refresh-1');
  f.update({region: 'us1'});
  const reads = f.counts().walletCalls;
  await assert.rejects(collectBirdOAuth(f.env, id, next.ciphertext, {...next.values, expiresAt:'0'}, f.receipt, f.fetcher),
    ReauthorizationRequired);
  assert.equal(f.counts().walletCalls, reads);
  assert.equal(f.counts().revoked, 'refresh-2');
  assert.equal(await revokeBird({...next.values, transport:'other'}, f.fetcher), false);
});

test('Bird billing scope and original regional wallet constrain reauthorization', async () => {
  const f = await birdFixture();
  const id = (await finishBird(f.env, f.session, await f.start(), f.fetcher))!;
  const old = await f.stored(id);
  const wrong = await f.start(id);
  f.update({wallet: 'wal_01krdgeqcxet5s7t44vh8rt9mh'});
  await assert.rejects(finishBird(f.env, f.session, wrong, f.fetcher));
  assert.equal((await f.stored(id)).ciphertext, old.ciphertext);
  const broad = await f.start();
  f.update({scope: 'org:billing:read org:billing:write'});
  const before = f.counts().walletCalls;
  await assert.rejects(finishBird(f.env, f.session, broad, f.fetcher));
  assert.equal(f.counts().walletCalls, before);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM connections').get()!.n, 1);
});

test('Bird never retries an uncertain one-use refresh or sends secrets to URLs supplied by discovery', async () => {
  const f = await birdFixture();
  const urls: string[] = [];
  const changed: typeof fetch = async (input, init) => {
    const url = String(input);
    urls.push(url);
    const response = await f.fetcher(input, init);
    const data = await response.json() as Record<string, unknown>;
    if ('token_endpoint' in data) data.token_endpoint = 'https://wrong.test/token';
    return Response.json(data);
  };
  await assert.rejects(beginBird(f.env, f.session, f.origin, 'Test', undefined, changed));
  assert.equal(urls.length, 2);
  const id = (await finishBird(f.env, f.session, await f.start(), f.fetcher))!;
  const {ciphertext, values} = await f.stored(id);
  f.update({uncertain:true});
  for (const _ of [1,2])
    await assert.rejects(collectBirdOAuth(f.env,id,ciphertext,{...values, expiresAt:'0'},f.receipt,f.fetcher), ReauthorizationRequired);
  assert.equal(f.counts().refreshes, 1);
});

test('Bird retries a revoked access token once, pauses on denied billing scope, and preserves wallet-source evidence', async () => {
  const f = await birdFixture();
  const id = (await finishBird(f.env, f.session, await f.start(), f.fetcher))!;
  const {ciphertext, values} = await f.stored(id);
  let reads = 0;
  const expired: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/billing/wallets') && ++reads === 1) return new Response(null, {status:401});
    return f.fetcher(input, init);
  };
  const receipt = new Date(Date.parse(f.receipt) + 10_000).toISOString();
  const page = await collectBirdOAuth(f.env, id, ciphertext, values, f.receipt, expired, () => receipt);
  assert.equal(reads, 2);
  assert.equal(f.counts().refreshes, 1);
  assert.ok(page.observations.every(o => o.observedAt === receipt));
  assert.ok(page.refreshMetricIds?.includes('bird.wallet_balance'));
  assert.deepEqual(page.sources, [{id:'bird-wallets', status:'available'}]);
  const saved = await f.stored(id);
  f.update({walletStatus:403});
  await assert.rejects(collectBirdOAuth(f.env, id, saved.ciphertext, saved.values, f.receipt, f.fetcher), e => {
    assert.ok(e instanceof ReauthorizationRequired);
    assert.deepEqual(e.sources, [{id:'bird-wallets', status:'unavailable', error:'unauthorized'}]);
    return true;
  });
  assert.equal(f.counts().refreshes, 1);
});
