import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { digestToken } from '../../../packages/core/src/security.ts';
import { authenticator } from '../test/webauthn-fixture.ts';

const workerConfig = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const teamPath = '/settings/team';
const teamRecoveryPath = teamPath + '/recovery';
const approvalPath = teamRecoveryPath + '/approval';
const recoveryPath = '/recover/ceremony';
const loginPath = '/login/passkey';
const sessionCookie = 'finopsdeck_session';
const recoveryCookie = 'finopsdeck_recover';
const bootstrapId = 'bootstrap-owner';
const otherOrigin = { origin: 'https://other.example' };
const random = () => randomBytes(32).toString('base64url');

async function jsonOk(response) {
  assert.equal(response.status, 200);
  return response.json();
}

async function recoveryFixture(t) {
  const config = JSON.parse(await readFile(workerConfig, 'utf8'));
  config.main = resolve(dirname(workerConfig), config.main);
  config.assets.directory = resolve(dirname(workerConfig), config.assets.directory);
  config.kv_namespaces = [{ binding: 'OAUTH_KV', id: '11111111111111111111111111111111' }];
  const directory = await mkdtemp(join(tmpdir(), 'finopsdeck-recovery-'));
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const configPath = join(directory, 'wrangler.json');
  const setupToken = random();
  const password = random();
  await writeFile(configPath, JSON.stringify(config));
  server = createTestHarness({
    root: directory, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: random() } }]
  });
  const origin = (await server.listen()).url.origin;
  const { DB } = await server.getWorker().getEnv();
  for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8');
    await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
  }

  function fetchPath(path, options) {
    return server.fetch(new URL(path, origin).href, { redirect: 'manual', ...options });
  }

  function browser() {
    const cookies = new Map();
    async function request(path, { form, json, headers = {} } = {}) {
      const body = form ? new URLSearchParams(form) : json ? JSON.stringify(json) : undefined;
      const response = await fetchPath(path, {
        method: body ? 'POST' : 'GET', body,
        headers: {
          accept: 'text/html',
          'accept-language': 'en',
          cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
          ...(body ? { origin } : {}),
          ...(json ? { 'content-type': 'application/json' } : {}),
          ...headers
        }
      });
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';', 1)[0];
        const i = pair.indexOf('=');
        const key = pair.slice(0, i);
        const value = pair.slice(i + 1);
        if (value) cookies.set(key, value);
        else cookies.delete(key);
      }
      return response;
    }
    return { cookies, request, post: (path, json, headers) => request(path, { json, headers }) };
  }

  const bootstrap = browser();
  const setup = await bootstrap.request('/setup', {
    form: { setupToken, password, locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' }
  });
  assert.equal(setup.status, 303);

  async function enroll(displayName, role = 'viewer') {
    const issued = await bootstrap.request(teamPath + '?/invite', { form: { displayName, role } });
    assert.equal(issued.status, 200);
    const code = (await issued.text()).match(/<code[^>]+\bdata-invite-code(?:=""|(?=[\s>]))[^>]*>([A-Za-z0-9_-]{43})<\/code>/)?.[1];
    assert.ok(code, 'the legacy invitation flow issues a one-time code');
    const member = browser();
    const device = authenticator(origin);
    const options = await jsonOk(await member.post('/join/ceremony', { step: 'options', code }));
    const response = device.register(options.challenge);
    assert.deepEqual(await jsonOk(await member.post('/join/ceremony', { step: 'verify', response })), { ok: true });
    return { member, device, id: options.user.id };
  }

  return { DB, bootstrap, browser, enroll, fetchPath, origin, password };
}

const issue = targetId => ({ action: 'issue', targetId });
const accessApproval = (actor, operation, password) => actor.post(approvalPath, { step: 'accessKey', operation, password });
const approvalOptions = (actor, operation, headers) => actor.post(approvalPath, { step: 'options', operation }, headers);
const recoveryOptions = (browser, code, headers) => browser.post(recoveryPath, { step: 'options', code }, headers);
const recoveryVerify = (browser, response, headers) => browser.post(recoveryPath, { step: 'verify', response }, headers);

async function promoteAdmin(bootstrap, password, memberId) {
  const change = { memberId, action: 'role', role: 'owner', expectedRole: 'admin', expectedStatus: 'active' };
  const result = await bootstrap.post(teamPath + '/reauth', { step: 'accessKey', change, password });
  assert.deepEqual(await jsonOk(result), { ok: true });
}

async function passkeyLogin(browser, device, userHandle, counter) {
  const options = await jsonOk(await browser.post(loginPath, { step: 'options' }));
  const response = device.authenticate(options.challenge, userHandle, counter);
  return browser.post(loginPath, { step: 'verify', response });
}

async function createMcpGrant({ owner, fetchPath, origin }) {
  const callback = 'https://recovery-client.example/callback';
  const registered = await owner.request('/settings/mcp?/register', {
    form: { name: 'Recovery test client', redirectUri: callback }
  });
  assert.equal(registered.status, 200);
  const client = (await registered.text()).match(/<code data-created-client(?:="")?>([A-Za-z0-9_-]{16})<\/code>/)?.[1];
  assert.ok(client);
  const verifier = random();
  const resource = origin + '/mcp';
  const query = new URLSearchParams({
    client_id: client, redirect_uri: callback, response_type: 'code', scope: 'mcp:read', state: random(),
    resource, code_challenge: await digestToken(verifier), code_challenge_method: 'S256'
  });
  const consent = await owner.request('/authorize?' + query);
  assert.equal(consent.status, 200);
  const handle = (await consent.text()).match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(handle);
  const decision = await owner.request('/authorize', { form: { decision: 'approve', handle } });
  assert.equal(decision.status, 303);
  const code = new URL(decision.headers.get('location')).searchParams.get('code');
  assert.ok(code);
  const token = fields => fetchPath('/oauth/token', {
    method: 'POST', body: new URLSearchParams({ client_id: client, resource, ...fields })
  });
  const grant = await jsonOk(await token({
    grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier
  }));
  assert.ok(grant.access_token);
  assert.ok(grant.refresh_token);
  return {
    list: () => fetchPath('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + grant.access_token, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    }),
    refresh: () => token({ grant_type: 'refresh_token', refresh_token: grant.refresh_token })
  };
}

test('only a workspace owner can issue or cancel recovery, and cancellation leaves existing access intact', { timeout: 60_000 }, async t => {
  const { DB, bootstrap, browser, enroll, origin, password } = await recoveryFixture(t);
  const { member, device, id } = await enroll('Billing viewer');
  const { member: admin, device: adminKey, id: adminId } = await enroll('Billing admin', 'admin');
  for (const [actor, targetId] of [[member, adminId], [admin, id]]) {
    assert.equal((await actor.request(teamRecoveryPath)).status, 403);
    assert.equal((await approvalOptions(actor, issue(targetId))).status, 403);
    assert.equal((await accessApproval(actor, issue(targetId), password)).status, 403);
  }
  assert.equal((await accessApproval(bootstrap, issue(bootstrapId), password)).status, 400);
  assert.equal((await accessApproval(bootstrap, issue(id), random())).status, 400);

  const approved = await jsonOk(await accessApproval(bootstrap, issue(id), password));
  assert.equal(approved.ok, true);
  assert.match(approved.code, /^[A-Za-z0-9_-]{43}$/);
  const recoveryId = await DB.prepare('SELECT id FROM workspace_passkey_recoveries WHERE code_hash=?')
    .bind(await digestToken(approved.code)).first('id');
  assert.ok(recoveryId, 'the stored recovery can be identified by its code digest');
  const claimant = browser();
  const options = await jsonOk(await recoveryOptions(claimant, approved.code));
  assert.equal(options.user.id, id);
  const response = authenticator(origin).register(options.challenge);
  const revoke = { action: 'revoke', targetId: id, recoveryId };
  assert.equal((await approvalOptions(admin, revoke)).status, 403);
  await promoteAdmin(bootstrap, password, adminId);
  assert.equal((await accessApproval(admin, revoke, password)).status, 403);
  const cancellation = await jsonOk(await approvalOptions(admin, revoke));
  const proof = adminKey.authenticate(cancellation.challenge, adminId, 1);
  assert.deepEqual(await jsonOk(await admin.post(approvalPath, { step: 'verify', response: proof })), { ok: true });
  assert.equal((await recoveryVerify(claimant, response)).status, 400);
  assert.equal((await recoveryOptions(claimant, approved.code)).status, 400);
  assert.equal((await member.request('/settings')).status, 200);
  assert.deepEqual(await jsonOk(await passkeyLogin(browser(), device, id, 1)), { ok: true });

  const { results: events } = await DB.prepare('SELECT * FROM workspace_recovery_audit_events ORDER BY created_at').all();
  assert.deepEqual(events.map(event => ({ action: event.action, actor: event.actor_id, target: event.target_id })), [
    { action: 'recovery.issued', actor: bootstrapId, target: id },
    { action: 'recovery.revoked', actor: adminId, target: id }
  ]);
  assert.ok(!JSON.stringify(events).includes(approved.code));
  assert.ok(!JSON.stringify(events).includes(password));
});

test('passkey-approved recovery replaces the existing owner’s keys and access while preserving their identity', { timeout: 60_000 }, async t => {
  const { DB, bootstrap, browser, enroll, fetchPath, origin, password } = await recoveryFixture(t);
  const { member: owner, device: firstKey, id } = await enroll('Finance owner', 'admin');
  const secondKey = authenticator(origin);
  const bootstrapKey = authenticator(origin);
  const personalPath = '/settings/passkeys/member-ceremony';
  const bootstrapPath = '/settings/passkeys/ceremony';

  const legacy = await jsonOk(await bootstrap.post(bootstrapPath, { step: 'options', password, label: 'Legacy key' }));
  assert.deepEqual(await jsonOk(await bootstrap.post(bootstrapPath, {
    step: 'verify', response: bootstrapKey.register(legacy.challenge)
  })), { ok: true });
  const otherBootstrap = browser();
  assert.deepEqual(await jsonOk(await passkeyLogin(otherBootstrap, bootstrapKey, legacy.user.id, 1)), { ok: true });

  await promoteAdmin(bootstrap, password, id);
  const prefs = { locale: 'de', timeZone: 'Europe/Berlin', displayCurrency: 'EUR' };
  assert.equal((await owner.request('/settings?/save', { form: prefs })).status, 200);
  assert.equal((await owner.request('/theme', { form: { theme: 'dark', returnTo: '/settings' } })).status, 303);
  const proof = await jsonOk(await owner.post(personalPath, { step: 'authorize', action: 'add', label: 'Second old key' }));
  const second = await jsonOk(await owner.post(personalPath, { step: 'approve', response: firstKey.authenticate(proof.challenge, id, 1) }));
  assert.deepEqual(await jsonOk(await owner.post(personalPath, { step: 'register', response: secondKey.register(second.challenge) })), { ok: true });
  const firstSession = browser();
  const secondSession = browser();
  assert.deepEqual(await jsonOk(await passkeyLogin(firstSession, firstKey, id, 2)), { ok: true });
  assert.deepEqual(await jsonOk(await passkeyLogin(secondSession, secondKey, id, 1)), { ok: true });
  const pendingLogin = browser();
  const pendingOptions = await jsonOk(await pendingLogin.post(loginPath, { step: 'options' }));
  const staleAssertion = firstKey.authenticate(pendingOptions.challenge, id, 3);
  const grant = await createMcpGrant({ owner, fetchPath, origin });
  assert.equal((await grant.list()).status, 200);

  assert.equal((await accessApproval(owner, issue(id), password)).status, 403);
  assert.equal((await approvalOptions(owner, issue(id))).status, 409);
  assert.equal((await approvalOptions(bootstrap, issue(id), otherOrigin)).status, 403);
  const unrelated = await jsonOk(await approvalOptions(bootstrap, issue(id)));
  assert.equal((await bootstrap.post(approvalPath, {
    step: 'verify', response: secondKey.authenticate(unrelated.challenge, id, 2)
  })).status, 400);
  const approval = await jsonOk(await approvalOptions(bootstrap, issue(id)));
  const assertion = bootstrapKey.authenticate(approval.challenge, legacy.user.id, 2);
  const verify = { step: 'verify', response: assertion, operation: { action: 'revoke', targetId: id, recoveryId: random() } };
  assert.equal((await otherBootstrap.post(approvalPath, verify)).status, 400);
  assert.equal((await bootstrap.post(approvalPath, verify, otherOrigin)).status, 403);
  const approved = await jsonOk(await bootstrap.post(approvalPath, verify));
  assert.equal(approved.ok, true);
  assert.match(approved.code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await bootstrap.post(approvalPath, verify)).status, 400);
  const team = await bootstrap.request(teamPath);
  assert.equal(team.status, 200);
  assert.match(await team.text(), /href="\/settings\/team\/recovery"/);
  const pending = await bootstrap.request(teamRecoveryPath);
  assert.equal(pending.status, 200);
  assert.ok(!(await pending.text()).includes(approved.code));

  const claimant = browser();
  const login = await claimant.request('/login');
  assert.equal(login.status, 200);
  assert.match(await login.text(), /href="\/recover"/);
  assert.equal((await claimant.request('/recover')).status, 200);
  assert.equal((await recoveryOptions(claimant, approved.code, otherOrigin)).status, 403);
  assert.equal((await recoveryOptions(owner, approved.code)).status, 403);
  const enrollment = await recoveryOptions(claimant, approved.code);
  assert.match(enrollment.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(enrollment.headers.get('set-cookie'), /SameSite=Strict/i);
  const binding = claimant.cookies.get(recoveryCookie);
  assert.ok(binding);
  const replacementOptions = await jsonOk(enrollment);
  assert.equal(replacementOptions.user.id, id);
  assert.deepEqual(replacementOptions.excludeCredentials.map(item => item.id).sort(), [firstKey.id, secondKey.id].sort());
  const replacement = authenticator(origin);
  const attestation = replacement.register(replacementOptions.challenge);
  assert.equal((await recoveryVerify(browser(), attestation)).status, 400);
  assert.equal((await recoveryVerify(claimant, attestation, otherOrigin)).status, 403);
  assert.deepEqual(await jsonOk(await recoveryVerify(claimant, attestation)), { ok: true });
  assert.equal(claimant.cookies.has(recoveryCookie), false);
  const replay = browser();
  assert.equal((await recoveryOptions(replay, approved.code)).status, 400);
  replay.cookies.set(recoveryCookie, binding);
  assert.equal((await recoveryVerify(replay, attestation)).status, 400);

  const hash = await digestToken(claimant.cookies.get(sessionCookie));
  assert.equal(await DB.prepare('SELECT member_id FROM workspace_member_sessions WHERE token_hash=?').bind(hash).first('member_id'), id);
  const { results: accounts } = await DB.prepare('SELECT id FROM workspace_members ORDER BY id').all();
  assert.deepEqual(accounts.map(account => account.id).sort(), [bootstrapId, id].sort());
  const existing = await DB.prepare(`SELECT role,status,display_name AS name,locale,time_zone AS timeZone,
    display_currency AS displayCurrency,theme FROM workspace_members WHERE id=?`).bind(id).first();
  assert.deepEqual(existing, { role: 'owner', status: 'active', name: 'Finance owner', theme: 'dark', ...prefs });
  const settings = await claimant.request('/settings');
  assert.equal(settings.status, 200);
  assert.match(await settings.text(), /<html lang="de" data-theme="dark">/);
  assert.equal((await claimant.request(teamPath)).status, 200);
  const { results: keys } = await DB.prepare('SELECT id FROM workspace_member_passkeys WHERE member_id=?').bind(id).all();
  assert.deepEqual(keys, [{ id: replacement.id }]);
  for (const stale of [owner, firstSession, secondSession]) {
    assert.equal((await stale.request('/settings')).headers.get('location'), '/login');
  }
  assert.equal((await pendingLogin.post(loginPath, { step: 'verify', response: staleAssertion })).status, 400);
  assert.equal((await passkeyLogin(browser(), secondKey, id, 2)).status, 400);
  assert.deepEqual(await jsonOk(await passkeyLogin(browser(), replacement, id, 1)), { ok: true });
  assert.deepEqual(await jsonOk(await passkeyLogin(browser(), bootstrapKey, legacy.user.id, 3)), { ok: true });
  assert.equal((await browser().request('/login', { form: { password } })).status, 303);
  assert.equal((await grant.list()).status, 401);
  const refresh = await grant.refresh();
  assert.equal(refresh.status, 400);
  assert.equal((await refresh.json()).error, 'invalid_grant');

  const { results: events } = await DB.prepare('SELECT * FROM workspace_recovery_audit_events ORDER BY created_at').all();
  assert.deepEqual(events.map(event => ({ action: event.action, actor: event.actor_id, target: event.target_id })), [
    { action: 'recovery.issued', actor: bootstrapId, target: id },
    { action: 'recovery.completed', actor: id, target: id }
  ]);
  const audit = await bootstrap.request(teamPath + '/audit');
  assert.equal(audit.status, 200);
  const page = await audit.text();
  for (const event of events) assert.ok(page.includes(`data-team-audit-event="${event.id}"`));
  const output = page + JSON.stringify(events);
  const secrets = [approved.code, await digestToken(approved.code), binding, password,
    assertion.response.signature, attestation.response.attestationObject];
  for (const secret of secrets) {
    assert.ok(!output.includes(secret));
  }
});
