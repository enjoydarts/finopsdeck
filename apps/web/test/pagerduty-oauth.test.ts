import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import {createToken,decryptCredentials,digestToken,encryptCredentials} from '../../../packages/core/src/security.ts';
import {beginPagerDutyOAuth,collectPagerDutyOAuth,finishPagerDutyOAuth} from '../src/lib/server/pagerduty-oauth.ts';

const issuer='https://identity.pagerduty.com',site='api.eu.pagerduty.com';
const app='https://app.example.invalid',clientId='fixture-client',secret='client-fixture-only';
const callbackPath='/oauth/callback/pagerduty';
const at='2026-12-01T09:00:00Z';
const encoder=new TextEncoder();
const keys=crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,
  publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const b64=(bytes:Uint8Array)=>Buffer.from(bytes).toString('base64url');
const segment=(data:unknown)=>b64(encoder.encode(JSON.stringify(data)));

async function fixture(){
  const db=new DatabaseSync(':memory:');
  for(const file of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql','0103_workspace_outbound_oauth.sql']){
    db.exec(readFileSync(new URL('../../../packages/db/migrations/'+file,import.meta.url),'utf8'));
  }
  const key=createToken(),session=createToken();
  db.prepare("INSERT INTO admin VALUES (1,'hash',?,'en','UTC','USD','today')").run(app);
  db.prepare('INSERT INTO sessions VALUES (?,1,?)').run(await digestToken(session),Date.now()+60_000);
  function prepare(sql:string,args:SQLInputValue[]=[]){
    const stmt=db.prepare(sql);
    return {bind:(...values:SQLInputValue[])=>prepare(sql,values),first:async(column?:string)=>{
      const row=stmt.get(...args);
      return column?row?.[column]??null:row??null;
    },run:async()=>({meta:stmt.run(...args)})};
  }
  const env={DB:{prepare,batch:(rows:ReturnType<typeof prepare>[])=>Promise.all(rows.map(row=>row.run()))},
    DATA_ENCRYPTION_KEY_V1:key} as unknown as Env;
  const pair=await keys;
  const publicJwk={...await crypto.subtle.exportKey('jwk',pair.publicKey),alg:'RS256',use:'sig',kid:'fixture-key-id'};
  const settings={tokens:0,scope:'openid licenses.read',audience:'https://'+site,account:'PTEST01',newIdentity:false,
    unsigned:false,wrongHash:false,includeKey:true,throttled:false};
  const reads:string[]=[];
  let challenge='';
  async function identity(accessToken:string){
    const now=Math.floor(Date.now()/1_000);
    const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(accessToken)));
    const data=segment({alg:'RS256',kid:publicJwk.kid})+'.'+segment({
      iss:'https://app.pagerduty.com/global/oauth/anonymous',aud:[settings.audience,clientId],azp:clientId,
      iat:now,nbf:now,exp:now+60,purpose:'id',account_id:settings.account,sub:'private@example.invalid',
      at_hash:b64(settings.wrongHash?new Uint8Array(16):hash.slice(0,16))
    });
    const signed=await crypto.subtle.sign(pair.privateKey.algorithm,pair.privateKey,encoder.encode(data));
    return data+'.'+b64(settings.unsigned?new Uint8Array(256):new Uint8Array(signed));
  }
  const fetcher:typeof fetch=async(input,init)=>{
    const target=String(input);
    reads.push(target);
    assert.equal(init?.redirect,'manual');
    assert.equal(init?.credentials,'omit');
    const headers=new Headers(init?.headers);
    if(target===issuer+'/oauth/token'){
      assert.equal(init?.method,'POST');
      assert.ok(!headers.has('authorization'));
      const form=new URLSearchParams(String(init?.body));
      assert.equal(form.get('client_id'),clientId);
      assert.equal(form.get('client_secret'),secret);
      const code=form.get('grant_type')==='authorization_code';
      if(code){
        assert.equal(form.get('code'),'fixture-code');
        assert.equal(form.get('redirect_uri'),app+callbackPath);
        assert.equal(await digestToken(form.get('code_verifier')!),challenge);
      }else{
        assert.equal(form.get('grant_type'),'refresh_token');
        assert.equal(form.get('refresh_token'),'refresh-'+settings.tokens);
        assert.equal(form.has('code_verifier'),false);
        if(settings.throttled)return new Response(null,{status:429,headers:{'retry-after':'60'}});
      }
      const token=++settings.tokens,accessToken='access-'+token;
      return Response.json({token_type:'Bearer',access_token:accessToken,refresh_token:'refresh-'+token,
        expires_in:120,scope:settings.scope,...(code||settings.newIdentity?{id_token:await identity(accessToken)}:{})});
    }
    if(target===issuer+'/global/oauth/anonymous/jwks'){
      assert.equal(init?.method,'GET');
      assert.ok(!headers.has('authorization'));
      return Response.json({keys:settings.includeKey?[publicJwk]:[]});
    }
    assert.equal(target,'https://'+site+'/licenses');
    assert.equal(init?.method,'GET');
    assert.equal(headers.get('authorization'),'Bearer access-'+settings.tokens);
    return Response.json({licenses:[{id:'P123456',current_value:0,allocations_available:4}]});
  };
  async function start(connectionId?:string){
    const url=new URL(await beginPagerDutyOAuth(env,session,app,'test',connectionId?undefined:site,clientId,secret,connectionId));
    assert.equal(url.origin+url.pathname,issuer+'/oauth/authorize');
    assert.equal(url.searchParams.get('redirect_uri'),app+callbackPath);
    assert.equal(url.searchParams.get('scope'),'licenses.read');
    assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    challenge=url.searchParams.get('code_challenge')!;
    assert.ok(challenge);
    return new URL(app+callbackPath+'?'+new URLSearchParams({code:'fixture-code',state:url.searchParams.get('state')!,
      iss:'https://app.pagerduty.com/global/oauth/anonymous'}));
  }
  async function saved(id:string){
    const encrypted=String(db.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
    return {encrypted,grant:await decryptCredentials(key,id,encrypted)};
  }
  async function expire(id:string){
    const {grant}=await saved(id);
    const encrypted=await encryptCredentials(key,id,{...grant,expiresAt:String(Date.now()-100)});
    db.prepare('UPDATE credentials SET encrypted=? WHERE connection_id=?').run(encrypted,id);
    return saved(id);
  }
  return {db,env,session,fetcher,reads,settings,start,saved,expire};
}

test('PagerDuty binds an OAuth connection to a regional account and keeps that binding on refresh and reconnection',async()=>{
  const f=await fixture();
  try {
    const callback=await f.start();
    await assert.rejects(finishPagerDutyOAuth(f.env,createToken(),callback,f.fetcher),{code:'invalid_response'});
    assert.equal(f.settings.tokens,0);
    const wrong=new URL(callback);
    wrong.searchParams.set('iss','https://legacy.example.invalid/global/oauth/anonymous');
    await assert.rejects(finishPagerDutyOAuth(f.env,f.session,wrong,f.fetcher),{code:'invalid_response'});
    const id=await finishPagerDutyOAuth(f.env,f.session,callback,f.fetcher);
    assert.ok(id);
    await assert.rejects(finishPagerDutyOAuth(f.env,f.session,callback,f.fetcher),{code:'invalid_response'});
    const {encrypted,grant}=await f.expire(id);
    assert.equal(grant.site,site);
    assert.equal(grant.account,'PTEST01');
    assert.equal(JSON.stringify(grant).includes('private@example.invalid'),false);
    assert.equal(encrypted.includes(secret),false);
    const page=await collectPagerDutyOAuth(f.env,id,encrypted,grant,at,f.fetcher);
    assert.ok(page.observations.some(point=>point.metricId==='pagerduty.allocated_seats'&&point.value==='0'));
    assert.equal((await f.saved(id)).grant.refreshToken,'refresh-2');
    assert.equal(f.reads.filter(path=>path.includes('jwks')).length,1);
    f.settings.account='POTHER';
    await assert.rejects(finishPagerDutyOAuth(f.env,f.session,await f.start(id),f.fetcher),{code:'unauthorized'});
    assert.equal((await f.saved(id)).grant.account,'PTEST01');
  } finally {f.db.close();}
});
test('PagerDuty rejects a foreign audience, untrusted signatures, token substitution, and unexpected scopes',async()=>{
  const f=await fixture();
  try{
    for(const overrides of [{audience:'https://api.pagerduty.com'},{unsigned:true},{wrongHash:true},{includeKey:false},
      {scope:'openid'},{scope:'licenses.read analytics.write'}]){
      const previous={...f.settings};
      Object.assign(f.settings,overrides);
      await assert.rejects(finishPagerDutyOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
      Object.assign(f.settings,{...previous,tokens:f.settings.tokens});
    }
    assert.equal(f.reads.some(path=>path.endsWith('/licenses')),false);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n,0);
  } finally {f.db.close();}
});
test('PagerDuty discards a refreshed token when the new signed account changes',async()=>{
  const f=await fixture();
  try{
    const id=await finishPagerDutyOAuth(f.env,f.session,await f.start(),f.fetcher);
    assert.ok(id);
    const {encrypted,grant}=await f.expire(id);
    f.settings.newIdentity=true;f.settings.account='POTHER';
    await assert.rejects(collectPagerDutyOAuth(f.env,id,encrypted,grant,at,f.fetcher),{code:'unauthorized'});
    assert.equal((await f.saved(id)).grant.accessToken,'access-1');
    assert.equal(f.reads.filter(path=>path.endsWith('/licenses')).length,1);
  } finally {f.db.close();}
});

test('PagerDuty refresh honors an explicit throttle without revoking the previously bound grant',async()=>{
  const f=await fixture();
  try{
    const id=await finishPagerDutyOAuth(f.env,f.session,await f.start(),f.fetcher);
    assert.ok(id);
    const {encrypted,grant}=await f.expire(id);
    f.settings.throttled=true;
    await assert.rejects(collectPagerDutyOAuth(f.env,id,encrypted,grant,at,f.fetcher),error=>
      typeof error==='object'&&error!==null&&'code' in error&&error.code==='rate_limited'&&
      'retryAt' in error&&typeof error.retryAt==='number'&&error.retryAt>Date.now());
    assert.equal((await f.saved(id)).encrypted,encrypted);
    assert.equal(f.db.prepare('SELECT reauthorize FROM outbound_oauth_grants WHERE connection_id=?').get(id)?.reauthorize,0);
    f.settings.throttled=false;
    assert.ok((await collectPagerDutyOAuth(f.env,id,encrypted,grant,at,f.fetcher)).observations.length);
    assert.equal((await f.saved(id)).grant.refreshToken,'refresh-2');
  } finally{f.db.close();}
});
