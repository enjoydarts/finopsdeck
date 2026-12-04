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

const random = () => randomBytes(32).toString('base64url');
const workerConfig = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const teamPath = '/settings/team';
const enrollmentPath = '/join/ceremony';
const passkeyPath = '/login/passkey';
const personalPath = '/settings/passkeys/member-ceremony';
const reauthPath = '/settings/team/reauth';
const auditPath = '/settings/team/audit';

test('team onboarding, isolated passkey sign-in and reauthenticated member administration', { timeout: 60_000 }, async () => {
  const config = JSON.parse(await readFile(workerConfig,'utf8'));
  config.main = resolve(dirname(workerConfig),config.main);
  config.assets.directory = resolve(dirname(workerConfig),config.assets.directory);
  const directory = await mkdtemp(join(tmpdir(),'finopsdeck-team-'));
  const configPath = join(directory,'wrangler.json');
  const setupToken = random();
  const password = random();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({
    root: directory, workers: [{ configPath, secrets: { SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: random() } }]
  });
  try {
    const origin = (await server.listen()).url.origin;
    const { DB } = await server.getWorker().getEnv();
    for (const name of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }

    function browser(language = 'en') {
      const cookies = new Map();
      async function request(path, { form, json, headers = {} } = {}) {
        const body = form ? new URLSearchParams(form) : json ? JSON.stringify(json) : undefined;
        const result = await server.fetch(new URL(path,origin).href,{
          redirect:'manual', method:body ? 'POST' : 'GET', body,
          headers:{
            accept:'text/html',
            'accept-language': language,
            cookie:[...cookies].map(([key,value])=>key+'='+value).join('; '),
            ...(body ? { origin } : {}),
            ...(json ? { 'content-type':'application/json' } : {}),
            ...headers
          }
        });
        for (const line of result.headers.getSetCookie()) {
          const pair=line.split(';',1)[0];
          const i=pair.indexOf('=');
          if (pair.slice(i+1)) cookies.set(pair.slice(0,i),pair.slice(i+1));
          else cookies.delete(pair.slice(0,i));
        }
        return result;
      }
      return { request, cookies };
    }

    const owner = browser();
    const viewer = browser('pt-BR,pt;q=0.9');
    const stranger = browser();
    const authentic = authenticator(origin);
    assert.equal((await viewer.request('/join')).headers.get('location'),'/setup');
    assert.equal((await owner.request('/setup',{
      form:{ setupToken, password, locale:'ja', timeZone:'Asia/Tokyo', displayCurrency:'JPY' }
    })).status,303);
    assert.equal((await stranger.request(teamPath)).headers.get('location'),'/login');
    assert.equal((await viewer.request('/join')).status,200);
    const language = await stranger.request('/language',{form:{locale:'de',returnTo:'/join'}});
    assert.equal(language.headers.get('location'),'/join');
    assert.match(await (await stranger.request('/join')).text(),/<html lang="de"(?:\s|>)/);
    const external = await stranger.request('/language',{form:{locale:'en',returnTo:'https://other.example'}});
    assert.equal(external.headers.get('location'),'/login');
    assert.equal((await owner.request(teamPath)).status,200);
    assert.equal((await owner.request(teamPath+'?/invite',{form:{displayName:'Invalid fixture',role:'owner'}})).status,400);

    async function invite(displayName) {
      const issued = await owner.request(teamPath+'?/invite',{form:{displayName,role:'viewer'}});
      assert.equal(issued.status,200);
      const code = (await issued.text()).match(/<code[^>]+\bdata-invite-code(?:=""|(?=[\s>]))[^>]*>([A-Za-z0-9_-]{43})<\/code>/)?.[1];
      assert.ok(code,'invitation action response contains a one-time code');
      return code;
    }
    const code = await invite('Billing viewer');
    assert.ok(!(await (await owner.request(teamPath)).text()).includes(code),'subsequent responses omit the code');
    const claim = await DB.prepare('SELECT id,member_id AS memberId FROM workspace_invitations WHERE code_hash=?')
      .bind(await digestToken(code)).first();
    assert.ok(claim);
    assert.equal((await viewer.request(enrollmentPath,{
      json:{step:'options',code},headers:{origin:'https://other.example'}
    })).status,403);
    assert.equal((await owner.request(enrollmentPath,{json:{step:'options',code}})).status,403);
    for (let attempt=0; attempt<7; attempt++) {
      assert.equal((await viewer.request(enrollmentPath,{json:{step:'options',code:random()}})).status,400);
    }
    const issued = await viewer.request(enrollmentPath,{json:{step:'options',code}});
    assert.equal(issued.status,200);
    assert.match(issued.headers.get('set-cookie'),/HttpOnly/i);
    const registration = await issued.json();
    assert.equal(registration.user.id,claim.memberId);
    const attestation = authentic.register(registration.challenge);
    assert.equal((await stranger.request(enrollmentPath,{json:{step:'verify',response:attestation}})).status,400);
    const accepted = await viewer.request(enrollmentPath,{json:{step:'verify',response:attestation}});
    assert.equal(accepted.status,200);
    assert.deepEqual(await accepted.json(),{ok:true});
    assert.ok(viewer.cookies.has('finopsdeck_session'));
    assert.equal(viewer.cookies.has('finopsdeck_join'),false);
    assert.equal((await viewer.request(enrollmentPath,{json:{step:'options',code}})).status,403);
    assert.equal((await stranger.request(enrollmentPath,{json:{step:'options',code}})).status,429);
    await DB.prepare('DELETE FROM login_attempts').run();
    assert.equal((await stranger.request(enrollmentPath,{json:{step:'options',code}})).status,400);
    assert.equal((await stranger.request(enrollmentPath,{json:{step:'verify',response:attestation}})).status,400);
    assert.equal((await viewer.request('/join')).headers.get('location'),'/');
    assert.equal((await viewer.request('/api/v1/health')).status,200);
    assert.equal((await viewer.request(teamPath)).status,403);
    assert.equal((await viewer.request(teamPath+'?/invite',{form:{displayName:'Abuse fixture',role:'admin'}})).status,403);
    assert.equal((await viewer.request('/settings?/createToken',{form:{label:'Denied fixture'}})).status,403);
    assert.match(await (await viewer.request('/settings')).text(),/<html lang="pt"(?:\s|>)/);
    assert.equal((await DB.prepare('SELECT locale FROM workspace_members WHERE id=?').bind(claim.memberId).first('locale')),'pt');

    assert.equal((await viewer.request('/logout',{form:{}})).status,303);
    assert.equal((await viewer.request('/settings')).headers.get('location'),'/login');
    const getOptions = async () => {
      const response = await viewer.request(passkeyPath,{json:{step:'options'}});
      assert.equal(response.status,200);
      return response.json();
    };
    const wrong = await getOptions();
    assert.equal((await viewer.request(passkeyPath,{
      json:{step:'verify',response:authentic.authenticate(wrong.challenge,random(),1)}
    })).status,400);
    const options = await getOptions();
    const signed = authentic.authenticate(options.challenge,registration.user.id,1);
    assert.equal((await viewer.request(passkeyPath,{json:{step:'verify',response:signed}})).status,200);
    const viewerHash = await digestToken(viewer.cookies.get('finopsdeck_session'));
    assert.equal(await DB.prepare('SELECT member_id FROM workspace_member_sessions WHERE token_hash=?').bind(viewerHash).first('member_id'),claim.memberId);
    assert.equal(await DB.prepare('SELECT token_hash FROM sessions WHERE token_hash=?').bind(viewerHash).first(),null);
    assert.equal((await owner.request(teamPath)).status,200);

    const revokedCode = await invite('Withdrawn fixture');
    const revokedId = await DB.prepare('SELECT id FROM workspace_invitations WHERE code_hash=?')
      .bind(await digestToken(revokedCode)).first('id');
    assert.equal((await owner.request(teamPath+'?/revoke',{form:{inviteId:revokedId}})).status,200);
    assert.equal((await stranger.request(enrollmentPath,{json:{step:'options',code:revokedCode}})).status,400);
    const { results: audit } = await DB.prepare(`SELECT actor_id AS actor,action,target_id AS target,outcome
      FROM workspace_audit_events`).all();
    assert.equal(audit.length,4);
    assert.ok(audit.some(event=>event.actor===claim.memberId && event.action==='invitation.redeemed' &&
      event.target===claim.id && event.outcome==='success'));
    assert.ok(audit.some(event=>event.actor==='bootstrap-owner' && event.action==='invitation.revoked' &&
      event.target===revokedId && event.outcome==='success'));
    assert.ok(!JSON.stringify(audit).includes(code));
    assert.ok(!JSON.stringify(audit).includes(revokedCode));

    assert.equal((await viewer.request('/settings/passkeys')).status,200);
    assert.equal((await viewer.request('/settings/passkeys/ceremony',{json:{step:'options'}})).status,403);
    assert.equal((await owner.request(personalPath,{json:{step:'authorize',action:'add',label:'Other actor'}})).status,403);
    assert.equal((await viewer.request(personalPath,{json:{step:'authorize',action:'remove',id:authentic.id}})).status,400);
    const newDevice = authenticator(origin);
    const memberPasskey = (json,headers) => viewer.request(personalPath,{json,headers});
    const startAdd = {step:'authorize',action:'add',label:'Second device'};
    assert.equal((await memberPasskey(startAdd,{origin:'https://other.example'})).status,403);
    const addAuthorization = await memberPasskey(startAdd);
    assert.equal(addAuthorization.status,200);
    const proofOptions = await addAuthorization.json();
    const proofToAdd = authentic.authenticate(proofOptions.challenge,registration.user.id,2);
    const addApproved = await memberPasskey({step:'approve',response:proofToAdd});
    assert.equal(addApproved.status,200);
    assert.equal((await memberPasskey({step:'approve',response:proofToAdd})).status,400);
    const secondOptions = await addApproved.json();
    assert.equal(secondOptions.user.id,claim.memberId);
    assert.ok(secondOptions.excludeCredentials.some(item=>item.id===authentic.id));
    const secondCredential = newDevice.register(secondOptions.challenge);
    assert.equal((await memberPasskey({step:'register',response:secondCredential})).status,200);
    assert.equal((await memberPasskey({step:'register',response:secondCredential})).status,400);
    assert.match(await (await viewer.request('/settings/passkeys')).text(),/Second device/);
    assert.doesNotMatch(await (await owner.request('/settings/passkeys')).text(),/Second device/);
    const removeAuthorization = await memberPasskey({step:'authorize',action:'remove',id:newDevice.id});
    assert.equal(removeAuthorization.status,200);
    const removalOptions = await removeAuthorization.json();
    const proofToRemove = newDevice.authenticate(removalOptions.challenge,registration.user.id,1);
    assert.equal((await memberPasskey({step:'approve',response:proofToRemove,id:authentic.id})).status,200);
    assert.equal((await memberPasskey({step:'approve',response:proofToRemove})).status,400);
    assert.equal((await memberPasskey({step:'authorize',action:'remove',id:authentic.id})).status,400);
    const keys = await DB.prepare('SELECT id FROM workspace_member_passkeys WHERE member_id=?').bind(claim.memberId).all();
    assert.deepEqual(keys.results,[{id:authentic.id}]);
    const revokedDeviceOptions = await (await stranger.request(passkeyPath,{json:{step:'options'}})).json();
    const revokedDeviceProof = newDevice.authenticate(revokedDeviceOptions.challenge,registration.user.id,2);
    assert.equal((await stranger.request(passkeyPath,{json:{step:'verify',response:revokedDeviceProof}})).status,400);
    const passkeyAudit = (await DB.prepare(`SELECT action,actor_id AS actor,target_id AS target FROM workspace_passkey_audit_events
      WHERE action LIKE 'passkey.%' ORDER BY action`).all()).results;
    assert.deepEqual(passkeyAudit,[
      {action:'passkey.added',actor:claim.memberId,target:claim.memberId},
      {action:'passkey.removed',actor:claim.memberId,target:claim.memberId}
    ]);

    const promotion = {memberId:claim.memberId,action:'role',role:'owner',expectedRole:'viewer',expectedStatus:'active'};
    const byKey = (actor,change,key=password) => actor.request(reauthPath,{json:{step:'accessKey',change,password:key}});
    assert.equal((await byKey(viewer,promotion)).status,403);
    assert.equal((await viewer.request(auditPath)).status,403);
    assert.equal((await byKey(owner,promotion,random())).status,400);
    assert.equal((await byKey(owner,promotion)).status,200);
    assert.equal((await byKey(owner,promotion)).status,409);
    assert.equal((await viewer.request(auditPath)).status,200);

    const reviewer = browser();
    const reviewerDevice = authenticator(origin);
    const reviewerCode = await invite('Temporary reviewer');
    const reviewerOptionsResponse = await reviewer.request(enrollmentPath,{json:{step:'options',code:reviewerCode}});
    assert.equal(reviewerOptionsResponse.status,200);
    const reviewerOptions = await reviewerOptionsResponse.json();
    assert.equal((await reviewer.request(enrollmentPath,{
      json:{step:'verify',response:reviewerDevice.register(reviewerOptions.challenge)}
    })).status,200);
    const suspend = {memberId:reviewerOptions.user.id,action:'suspend',expectedRole:'viewer',expectedStatus:'active'};
    assert.equal((await byKey(viewer,suspend)).status,403);
    assert.equal((await viewer.request(reauthPath,{
      json:{step:'options',change:suspend},headers:{origin:'https://other.example'}
    })).status,403);
    const requestApproval = async () => {
      const result = await viewer.request(reauthPath,{json:{step:'options',change:suspend}});
      assert.equal(result.status,200);
      return result.json();
    };
    const verify = (browser,response) => browser.request(reauthPath,{json:{step:'verify',response,change:promotion}});
    const unrelated = await requestApproval();
    assert.equal((await verify(viewer,reviewerDevice.authenticate(unrelated.challenge,reviewerOptions.user.id,1))).status,400);
    const expired = await requestApproval();
    await DB.prepare('UPDATE workspace_member_reauth SET expires_at=0 WHERE session_hash=?').bind(viewerHash).run();
    assert.equal((await verify(viewer,authentic.authenticate(expired.challenge,registration.user.id,3))).status,400);
    const approval = await requestApproval();
    const proof = authentic.authenticate(approval.challenge,registration.user.id,3);
    assert.equal((await verify(owner,proof)).status,400);
    assert.equal((await verify(viewer,proof)).status,200);
    assert.equal((await verify(viewer,proof)).status,400);
    assert.equal((await reviewer.request('/settings')).headers.get('location'),'/login');
    assert.equal((await byKey(owner,{...suspend,action:'resume',expectedStatus:'suspended'})).status,200);
    assert.equal((await reviewer.request('/settings')).headers.get('location'),'/login');
    const auditPage = await (await owner.request(auditPath)).text();
    assert.match(auditPage,/Temporary reviewer/);
    assert.ok(!auditPage.includes(reviewerCode));
    assert.ok(!auditPage.includes(password));
  } finally {
    await server.close();
    await rm(directory,{recursive:true,force:true});
  }
});
