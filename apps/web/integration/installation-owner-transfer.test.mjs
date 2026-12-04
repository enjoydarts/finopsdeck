import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { createToken, digestToken } from '../../../packages/core/src/security.ts';
import { authenticator } from '../test/webauthn-fixture.ts';

const workerConfig = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const teamPath = '/settings/team';
const ownershipPath = teamPath + '/ownership';
const ceremonyPath = ownershipPath + '/ceremony';
const reauthPath = teamPath + '/reauth';
const passkeyLoginPath = '/login/passkey';
const sessionCookie = 'finopsdeck_session';
const bootstrapId = 'bootstrap-owner';

async function jsonOk(response) {
  assert.equal(response.status, 200);
  return response.json();
}

async function installationFixture(t) {
  const config = JSON.parse(await readFile(workerConfig, 'utf8'));
  config.main = resolve(dirname(workerConfig), config.main);
  config.assets.directory = resolve(dirname(workerConfig), config.assets.directory);
  const directory = await mkdtemp(join(tmpdir(), 'finopsdeck-ownership-'));
  const configPath = join(directory, 'wrangler.json');
  const setupToken = createToken();
  const password = createToken();
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  await writeFile(configPath, JSON.stringify(config));
  server = createTestHarness({
    root: directory,
    workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: createToken() } }]
  });
  const origin = (await server.listen()).url.origin;
  const { DB } = await server.getWorker().getEnv();
  for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL(name, migrations), 'utf8');
    await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
  }

  function browser() {
    const cookies = new Map();
    async function request(path, { form, json, headers = {} } = {}) {
      const body = form ? new URLSearchParams(form) : json ? JSON.stringify(json) : undefined;
      const response = await server.fetch(new URL(path, origin).href, {
        redirect: 'manual',
        method: body ? 'POST' : 'GET',
        body,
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
    return { cookies, request, post: (path, json) => request(path, { json }) };
  }

  const bootstrap = browser();
  assert.equal((await bootstrap.request('/setup', {
    form: { setupToken, password, locale: 'en', timeZone: 'UTC', displayCurrency: 'USD' }
  })).status, 303);
  const bootstrapDevice = authenticator(origin);
  const registrationPath = '/settings/passkeys/ceremony';
  const bootstrapOptions = await jsonOk(await bootstrap.post(registrationPath, {
    step: 'options', password, label: 'Original owner passkey'
  }));
  assert.deepEqual(await jsonOk(await bootstrap.post(registrationPath, {
    step: 'verify', response: bootstrapDevice.register(bootstrapOptions.challenge)
  })), { ok: true });

  async function enroll(displayName, role) {
    const issued = await bootstrap.request(teamPath + '?/invite', { form: { displayName, role } });
    assert.equal(issued.status, 200);
    const code = (await issued.text()).match(/<code[^>]+\bdata-invite-code(?:=""|(?=[\s>]))[^>]*>([A-Za-z0-9_-]{43})<\/code>/)?.[1];
    assert.ok(code, 'the invitation action returns a one-time code');
    const member = browser();
    const device = authenticator(origin);
    const options = await jsonOk(await member.post('/join/ceremony', { step: 'options', code }));
    assert.deepEqual(await jsonOk(await member.post('/join/ceremony', {
      step: 'verify', response: device.register(options.challenge)
    })), { ok: true });
    return { member, device, id: options.user.id };
  }

  async function sessionIdentity(actor) {
    const token = actor.cookies.get(sessionCookie);
    assert.ok(token, 'sign-in has issued a browser session');
    return DB.prepare(`SELECT member_id FROM workspace_member_sessions WHERE token_hash=?1
      UNION ALL SELECT m.id FROM sessions s JOIN workspace_members m ON m.bootstrap_admin_id=s.admin_id
      WHERE s.token_hash=?1`).bind(await digestToken(token)).first('member_id');
  }

  return { DB, bootstrap, bootstrapDevice, bootstrapHandle: bootstrapOptions.user.id, browser, enroll, origin, password, sessionIdentity };
}

const ownershipOptions = (actor, action, fields) => actor.post(ceremonyPath, { step: 'options', action, ...fields });
const ownershipVerify = (actor, response, newAccessKey) => actor.post(ceremonyPath, { step: 'verify', response, newAccessKey });

async function signInWithPasskey(actor, device, handle, counter) {
  const options = await jsonOk(await actor.post(passkeyLoginPath, { step: 'options' }));
  const response = device.authenticate(options.challenge, handle, counter);
  assert.deepEqual(await jsonOk(await actor.post(passkeyLoginPath, { step: 'verify', response })), { ok: true });
}

async function signInWithAccessKey(actor, password) {
  const response = await actor.request('/login', { form: { password } });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/');
}

test('passkey-approved installation transfer rotates access and preserves both member identities', { timeout: 60_000 }, async t => {
  const { DB, bootstrap, bootstrapDevice, bootstrapHandle, browser, enroll, origin, password, sessionIdentity } = await installationFixture(t);
  const { member: recipient, device: recipientDevice, id: recipientId } = await enroll('Successor', 'admin');
  const { member: observer, id: observerId } = await enroll('Other billing owner', 'admin');
  assert.equal((await observer.request(ownershipPath)).status, 403);
  for (const memberId of [recipientId, observerId]) {
    const change = { memberId, action: 'role', role: 'owner', expectedRole: 'admin', expectedStatus: 'active' };
    assert.deepEqual(await jsonOk(await bootstrap.post(reauthPath, { step: 'accessKey', change, password })), { ok: true });
  }
  assert.equal((await recipient.request('/logout', { form: {} })).status, 303);
  await signInWithPasskey(recipient, recipientDevice, recipientId, 1);
  assert.equal(await sessionIdentity(recipient), recipientId);
  const otherRecipientSession = browser();
  await signInWithPasskey(otherRecipientSession, recipientDevice, recipientId, 2);

  assert.equal((await bootstrap.request(ownershipPath)).status, 200, 'the installation custodian can open the transfer page');

  const tokenResponse = await bootstrap.request('/settings?/createToken', { form: { label: 'Existing read token' } });
  assert.equal(tokenResponse.status, 200);
  const readToken = (await tokenResponse.text()).match(/value="([A-Za-z0-9_-]{43})"[^>]*aria-describedby="token-warning"/)?.[1];
  assert.ok(readToken, 'the read token is available in the issuance response');
  const readApi = token => browser().request('/api/v1/health', { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await readApi(readToken)).status, 200);

  async function propose(counter) {
    const options = await jsonOk(await ownershipOptions(bootstrap, 'propose', { targetId: recipientId }));
    assert.deepEqual(options.allowCredentials.map(({ id }) => id), [bootstrapDevice.id]);
    const response = bootstrapDevice.authenticate(options.challenge, bootstrapHandle, counter);
    assert.deepEqual(await jsonOk(await ownershipVerify(bootstrap, response)), { ok: true });
    const page = await recipient.request(ownershipPath);
    assert.equal(page.status, 200);
    const id = (await page.text()).match(/\bdata-transfer-id="([^"]+)"/)?.[1];
    assert.ok(id, 'the designated recipient can find the pending transfer');
    return id;
  }

  const canceledId = await propose(1);
  assert.equal((await ownershipOptions(observer, 'accept', { transferId: canceledId })).status, 409);
  const cancelOptions = await jsonOk(await ownershipOptions(bootstrap, 'cancel', { transferId: canceledId }));
  const cancelProof = bootstrapDevice.authenticate(cancelOptions.challenge, bootstrapHandle, 2);
  assert.deepEqual(await jsonOk(await ownershipVerify(bootstrap, cancelProof)), { ok: true });
  assert.equal((await ownershipOptions(recipient, 'accept', { transferId: canceledId })).status, 409);
  assert.equal((await bootstrap.request(teamPath)).status, 200);
  assert.equal((await recipient.request(teamPath)).status, 200);
  const originalAccessBrowser = browser();
  await signInWithAccessKey(originalAccessBrowser, password);
  assert.equal(await sessionIdentity(originalAccessBrowser), bootstrapId);

  const transferId = await propose(3);
  assert.notEqual(transferId, canceledId);
  const accept = () => ownershipOptions(recipient, 'accept', { transferId });
  const newAccessKey = createToken();
  const rejectedOptions = await jsonOk(await accept());
  assert.deepEqual(rejectedOptions.allowCredentials.map(({ id }) => id), [recipientDevice.id]);
  const wrongPasskey = bootstrapDevice.authenticate(rejectedOptions.challenge, bootstrapHandle, 4);
  assert.equal((await ownershipVerify(recipient, wrongPasskey, newAccessKey)).status, 400);

  const acceptOptions = await jsonOk(await accept());
  const acceptProof = recipientDevice.authenticate(acceptOptions.challenge, recipientId, 3);
  assert.equal((await ownershipVerify(otherRecipientSession, acceptProof, newAccessKey)).status, 409);
  const previousSessions = [bootstrap, originalAccessBrowser, recipient, otherRecipientSession]
    .map(actor => actor.cookies.get(sessionCookie));
  assert.deepEqual(await jsonOk(await ownershipVerify(recipient, acceptProof, newAccessKey)), { ok: true });

  for (const staleSession of previousSessions) {
    const stale = browser();
    stale.cookies.set(sessionCookie, staleSession);
    assert.equal((await stale.request('/settings')).headers.get('location'), '/login');
    assert.equal((await stale.request('/api/v1/health')).status, 401);
  }
  assert.equal((await observer.request(teamPath)).status, 200);

  const oldAccess = browser();
  assert.equal((await oldAccess.request('/login', { form: { password } })).status, 400);
  assert.equal(oldAccess.cookies.has(sessionCookie), false);
  const byAccessKey = browser();
  await signInWithAccessKey(byAccessKey, newAccessKey);
  assert.equal(await sessionIdentity(byAccessKey), recipientId);
  const newDevice = authenticator(origin);
  const registrationPath = '/settings/passkeys/ceremony';
  const registration = await jsonOk(await byAccessKey.post(registrationPath, {
    step: 'options', password: newAccessKey, label: 'New owner recovery passkey'
  }));
  assert.equal(registration.user.id, recipientId);
  assert.deepEqual(registration.excludeCredentials.map(({ id }) => id), [recipientDevice.id]);
  assert.deepEqual(await jsonOk(await byAccessKey.post(registrationPath, {
    step: 'verify', response: newDevice.register(registration.challenge)
  })), { ok: true });
  const byNewPasskey = browser();
  await signInWithPasskey(byNewPasskey, newDevice, recipientId, 1);
  assert.equal(await sessionIdentity(byNewPasskey), recipientId);
  assert.equal((await readApi(readToken)).status, 200);
  assert.equal((await readApi(newAccessKey)).status, 401);

  const oldOwnerWithPasskey = browser();
  await signInWithPasskey(oldOwnerWithPasskey, bootstrapDevice, bootstrapHandle, 4);
  assert.equal(await sessionIdentity(oldOwnerWithPasskey), bootstrapId);
  const newOwnerWithPasskey = browser();
  await signInWithPasskey(newOwnerWithPasskey, recipientDevice, recipientId, 4);
  assert.equal(await sessionIdentity(newOwnerWithPasskey), recipientId);
  assert.equal((await oldOwnerWithPasskey.request(teamPath)).status, 200);
  assert.equal((await newOwnerWithPasskey.request(teamPath)).status, 200);
  assert.equal((await ownershipOptions(oldOwnerWithPasskey, 'propose', { targetId: observerId })).status, 409);

  const suspension = { memberId: recipientId, action: 'suspend', expectedRole: 'owner', expectedStatus: 'active' };
  const suspensionOptions = await jsonOk(await oldOwnerWithPasskey.post(reauthPath, { step: 'options', change: suspension }));
  assert.equal((await oldOwnerWithPasskey.post(reauthPath, {
    step: 'verify', response: bootstrapDevice.authenticate(suspensionOptions.challenge, bootstrapHandle, 5)
  })).status, 409);
  assert.equal((await newOwnerWithPasskey.request(teamPath)).status, 200);
  assert.deepEqual(await DB.prepare('SELECT owner_id, access_hash, generation FROM workspace_installation_authority WHERE id=1').first(),
    { owner_id: recipientId, access_hash: await digestToken(newAccessKey), generation: 1 });

  const { results: events } = await DB.prepare(`SELECT id, actor_id, action, target_id, outcome
    FROM workspace_installation_audit_events ORDER BY action`).all();
  assert.deepEqual(events.map(({ actor_id, action, target_id, outcome }) => [actor_id, action, target_id, outcome]), [
    [bootstrapId, 'ownership.canceled', recipientId, 'success'],
    [bootstrapId, 'ownership.proposed', recipientId, 'success'],
    [bootstrapId, 'ownership.proposed', recipientId, 'success'],
    [recipientId, 'ownership.transferred', bootstrapId, 'success']
  ]);
  const audit = await newOwnerWithPasskey.request(teamPath + '/audit');
  assert.equal(audit.status, 200);
  const auditHtml = await audit.text();
  for (const { id } of events) assert.ok(auditHtml.includes(`data-team-audit-event="${id}"`));
  for (const secret of [password, newAccessKey, readToken]) assert.ok(!auditHtml.includes(secret));

  const legacyDefaults = () => DB.prepare('SELECT locale,time_zone,display_currency FROM admin WHERE id=1').first();
  const before = await legacyDefaults();
  const demote = { memberId: bootstrapId, action: 'role', expectedRole: 'owner', role: 'viewer', expectedStatus: 'active' };
  assert.deepEqual(await jsonOk(await byAccessKey.post(reauthPath, {
    step:'accessKey', password:newAccessKey, change:demote
  })),{ok:true});
  assert.equal((await oldOwnerWithPasskey.request('/settings?/save', {
    form:{locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'JPY'}
  })).status,200);
  assert.deepEqual(await legacyDefaults(),before);
  assert.deepEqual(await DB.prepare('SELECT locale,time_zone,display_currency,role FROM workspace_members WHERE id=?').bind(bootstrapId).first(),
    {locale:'ja',time_zone:'Asia/Tokyo',display_currency:'JPY',role:'viewer'});

  const approvalPath = teamPath+'/recovery/approval';
  assert.equal((await observer.post(approvalPath,{step:'options',operation:{action:'issue',targetId:recipientId}})).status,409);
  const issued = await jsonOk(await byAccessKey.post(approvalPath,{
    step:'accessKey',password:newAccessKey,operation:{action:'issue',targetId:bootstrapId}
  }));
  const recovering = browser();
  const recoveredDevice = authenticator(origin);
  const enrollment = await jsonOk(await recovering.post('/recover/ceremony',{step:'options',code:issued.code}));
  assert.equal(enrollment.user.id,bootstrapHandle);
  assert.deepEqual(await jsonOk(await recovering.post('/recover/ceremony',{
    step:'verify',response:recoveredDevice.register(enrollment.challenge)
  })),{ok:true});
  assert.equal(await sessionIdentity(recovering),bootstrapId);
  assert.equal((await recovering.request('/settings')).status,200);
  assert.equal((await oldOwnerWithPasskey.request('/settings')).headers.get('location'),'/login');
  const savedLegacyKeys = await DB.prepare('SELECT id FROM passkeys ORDER BY id').all();
  assert.deepEqual(savedLegacyKeys.results.map(({id})=>id),[recoveredDevice.id]);
});
