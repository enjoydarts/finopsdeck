import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, decryptCredentials, digestToken } from '../../../packages/core/src/security.ts';
import { beginFirecrawlOAuth, finishFirecrawlOAuth, revokeFirecrawlOAuth } from '../src/lib/server/firecrawl-oauth.ts';

const app = 'https://finops.example.invalid';
const issuer = 'https://www.firecrawl.dev';
const resource = 'https://api.firecrawl.dev/';
const callback = app + '/oauth/callback/firecrawl';
const client = 'fixture-public-client';
const scope = 'firecrawl:global offline_access';
const issuerMetadata = {
  issuer, resource, authorization_endpoint: issuer + '/api/oauth/authorize',
  token_endpoint: issuer + '/api/oauth/token', registration_endpoint: issuer + '/api/oauth/register',
  revocation_endpoint: issuer + '/api/oauth/revoke', response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  scopes_supported: scope.split(' '), code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'],
  bearer_methods_supported: ['header']
};

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql','0103_workspace_outbound_oauth.sql']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/' + name, import.meta.url), 'utf8'));
  }
  const encryptionKey = createToken(), session = createToken();
  sqlite.prepare("INSERT INTO admin VALUES (1,'hash',?,'en','UTC','USD','today')").run(app);
  sqlite.prepare('INSERT INTO sessions VALUES (?,1,?)').run(await digestToken(session), Date.now() + 60_000);
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      first: async (column?: string) => {
        const row = statement.get(...args);
        return column ? row?.[column] ?? null : row ?? null;
      },
      run: async () => /^\s*SELECT/i.test(sql)
        ? { results: statement.all(...args), meta: { changes: 0 } }
        : { results: [], meta: statement.run(...args) }
    };
  }
  const env = { DB: { prepare, batch: (rows: ReturnType<typeof prepare>[]) => Promise.all(rows.map(row => row.run())) },
    DATA_ENCRYPTION_KEY_V1: encryptionKey } as unknown as Env;
  const flags = { wrongTeam: false, conflictingGrant: false, badTokenLifetime: false, badReport: false, revokeDenied: false, registrations: 0,
    exchanges: 0, probes: 0, revocations: [] as string[] };
  let challenge = '';
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers);
    assert.equal(init?.redirect, 'manual');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.credentials, 'omit');
    assert.equal(url.search, '');
    if (url.href === resource + 'v2/team/credit-usage') {
      assert.equal(init?.method, 'GET');
      assert.equal(headers.get('authorization'), 'Bearer fco_fixture-' + flags.exchanges);
      flags.probes++;
      return Response.json(flags.badReport
        ? { success: true, has_more: true, data: { remainingCredits: 0, planCredits: -100 } }
        : { success: true, data: { remainingCredits: 0, planCredits: 100 } });
    }
    assert.equal(url.origin, issuer);
    assert.equal(headers.has('authorization'), false);
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      assert.equal(init?.method, 'GET');
      return Response.json(issuerMetadata);
    }
    assert.equal(init?.method, 'POST');
    if (url.pathname === '/api/oauth/register') {
      flags.registrations++;
      const requested = JSON.parse(String(init?.body));
      assert.deepEqual(requested, { client_name: 'FinOpsDeck',
        redirect_uris: [callback], grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'none' });
      return Response.json({ ...requested, client_id: client }, { status: 201 });
    }
    const form = new URLSearchParams(String(init?.body));
    if (url.pathname === '/api/oauth/revoke') {
      flags.revocations.push(form.get('token')!);
      return new Response(null, { status: flags.revokeDenied ? 503 : 200 });
    }
    assert.equal(url.pathname, '/api/oauth/token');
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('redirect_uri'), callback);
    assert.equal(form.get('client_id'), client);
    assert.equal(form.get('resource'), resource);
    assert.equal(await digestToken(form.get('code_verifier')!), challenge);
    const count = ++flags.exchanges;
    return Response.json({ access_token: 'fco_fixture-' + count, refresh_token: 'fcr_fixture-' + count,
      token_type: 'bearer', scope, expires_in: flags.badTokenLifetime ? 0.5 : 3600,
      user_id: 'example-user', team_id: flags.wrongTeam ? 'other-team' : 'example-team',
      ...(flags.conflictingGrant ? { error: 'invalid_grant' } : {}) });
  };
  async function authorize(id?: string) {
    const url = new URL(await beginFirecrawlOAuth(env, session, app, 'Firecrawl fixture', id, fetcher));
    assert.equal(url.origin + url.pathname, issuer + '/api/oauth/authorize');
    assert.equal(url.searchParams.get('resource'), resource);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('scope'), scope);
    challenge = url.searchParams.get('code_challenge')!;
    return new URL(callback + '?' + new URLSearchParams({ code: 'fixture-code', state: url.searchParams.get('state')! }));
  }
  async function credentials(id: string) {
    const encrypted = String(sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
    assert.ok(!encrypted.includes('fco_fixture'));
    return decryptCredentials(encryptionKey, id, encrypted);
  }
  return {sqlite, env, fetcher, session, flags, authorize, credentials};
}

test('Firecrawl browser authorization binds a public PKCE grant and reconnects only the same team', async () => {
  const f = await fixture();
  try {
    const cb = await f.authorize();
    const wrongIssuer = new URL(cb);
    wrongIssuer.searchParams.set('iss','https://different.example.invalid');
    await assert.rejects(finishFirecrawlOAuth(f.env,f.session,wrongIssuer,f.fetcher),{code:'invalid_response'});
    const opened = await finishFirecrawlOAuth(f.env,f.session,cb,f.fetcher);
    assert.ok(opened);
    const {id} = opened;
    assert.equal(opened.previousGrantRevocationFailed,false);
    assert.equal((await f.credentials(id)).account,'team:example-team');
    await assert.rejects(finishFirecrawlOAuth(f.env,f.session,cb,f.fetcher),{code:'invalid_response'});
    f.flags.wrongTeam=true;
    await assert.rejects(finishFirecrawlOAuth(f.env,f.session,await f.authorize(id),f.fetcher),{code:'invalid_response'});
    assert.equal((await f.credentials(id)).refreshToken,'fcr_fixture-1');
    f.flags.wrongTeam=false;
    assert.deepEqual(await finishFirecrawlOAuth(f.env,f.session,await f.authorize(id),f.fetcher),
      {id,previousGrantRevocationFailed:false});
    const saved=await f.credentials(id);
    assert.equal(saved.refreshToken,'fcr_fixture-3');
    assert.equal(f.flags.probes,2);
    assert.equal(f.flags.registrations,1);
    assert.ok(await revokeFirecrawlOAuth(saved,f.fetcher));
    assert.deepEqual(f.flags.revocations,['fcr_fixture-2','fcr_fixture-1','fcr_fixture-3']);
  } finally { f.sqlite.close(); }
});

test('Firecrawl rejects and revokes invalid or contradictory grants before probing account data', async () => {
  const f = await fixture();
  try {
    f.flags.conflictingGrant=true;
    await assert.rejects(finishFirecrawlOAuth(f.env,f.session,await f.authorize(),f.fetcher),{code:'invalid_response'});
    f.flags.conflictingGrant=false;
    f.flags.badTokenLifetime=true;
    await assert.rejects(finishFirecrawlOAuth(f.env,f.session,await f.authorize(),f.fetcher),{code:'invalid_response'});
    assert.deepEqual(f.flags.revocations,['fcr_fixture-1','fcr_fixture-2']);
    assert.equal(f.flags.probes,0);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n,0);
  } finally { f.sqlite.close(); }
});

test('Firecrawl validates the probe as a real report and reports an older grant that needs manual revocation', async () => {
  const f = await fixture();
  try {
    f.flags.badReport = true;
    await assert.rejects(finishFirecrawlOAuth(f.env,f.session,await f.authorize(),f.fetcher),{code:'invalid_response'});
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n,0);
    assert.deepEqual(f.flags.revocations,['fcr_fixture-1']);
    f.flags.badReport = false;
    const opened = await finishFirecrawlOAuth(f.env,f.session,await f.authorize(),f.fetcher);
    assert.ok(opened);
    f.flags.revokeDenied = true;
    const replaced = await finishFirecrawlOAuth(f.env,f.session,await f.authorize(opened.id),f.fetcher);
    assert.deepEqual(replaced,{id:opened.id,previousGrantRevocationFailed:true});
    assert.equal((await f.credentials(opened.id)).refreshToken,'fcr_fixture-3');
    assert.deepEqual(f.flags.revocations,['fcr_fixture-1','fcr_fixture-2']);
  } finally { f.sqlite.close(); }
});
