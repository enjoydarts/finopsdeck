import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import {createToken,decryptCredentials,digestToken} from '../../../packages/core/src/security.ts';
import {beginBitlyOAuth,finishBitlyOAuth} from '../src/lib/server/bitly-oauth.ts';

const origin='https://app.example.invalid',issuer='https://bitly.com',api='https://api-ssl.bitly.com';
const clientId='client-fixture-id',clientSecret='client-fixture-secret',token='token-fixture-only';
const callbackPath='/oauth/callback/bitly';

async function fixture(){
  const db=new DatabaseSync(':memory:');
  for(const file of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql','0103_workspace_outbound_oauth.sql']){
    db.exec(readFileSync(new URL('../../../packages/db/migrations/'+file,import.meta.url),'utf8'));
  }
  const key=createToken(),session=createToken();
  db.prepare("INSERT INTO admin VALUES (1,'hash',?,'en','UTC','USD','today')").run(origin);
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
  const settings={login:'fixture-user',identity:'fixture-user',wrongContentType:false,requests:[] as string[]};
  const fetcher:typeof fetch=async(input,init)=>{
    const url=String(input);
    settings.requests.push(url);
    assert.equal(init?.redirect,'manual');
    assert.equal(init?.credentials,'omit');
    const headers=new Headers(init?.headers);
    if(url===api+'/oauth/access_token'){
      assert.equal(init?.method,'POST');
      assert.equal(headers.get('accept'),'application/json');
      assert.equal(headers.has('authorization'),false);
      assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init?.body))),{
        client_id:clientId,client_secret:clientSecret,grant_type:'authorization_code',
        code:'fixture-code',redirect_uri:origin+callbackPath
      });
      if(settings.wrongContentType)return new Response('access_token='+token);
      return Response.json({access_token:token,login:settings.login});
    }
    assert.equal(url,api+'/v4/user');
    assert.equal(init?.method,'GET');
    assert.equal(headers.get('authorization'),'Bearer '+token);
    return Response.json({login:settings.identity,primary_email:'fixture@example.invalid'});
  };
  async function start(id?:string){
    const url=new URL(await beginBitlyOAuth(env,session,origin,'fixture',clientId,clientSecret,id));
    assert.equal(url.origin+url.pathname,issuer+'/oauth/authorize');
    assert.deepEqual([...url.searchParams.keys()].sort(),['client_id','redirect_uri','state']);
    assert.equal(url.searchParams.get('client_id'),clientId);
    assert.equal(url.searchParams.get('redirect_uri'),origin+callbackPath);
    return new URL(origin+callbackPath+'?'+new URLSearchParams({code:'fixture-code',state:url.searchParams.get('state')!}));
  }
  async function saved(id:string){
    const encrypted=String(db.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
    return {encrypted,grant:await decryptCredentials(key,id,encrypted)};
  }
  return {db,env,session,fetcher,settings,start,saved};
}

test('Bitly OAuth checks single-use state and verifies the token user before saving an encrypted grant',async()=>{
  const f=await fixture();
  try {
    const callback=await f.start();
    await assert.rejects(finishBitlyOAuth(f.env,createToken(),callback,f.fetcher),{code:'invalid_response'});
    const shifted=new URL(callback);shifted.searchParams.append('state','fixture-other');
    await assert.rejects(finishBitlyOAuth(f.env,f.session,shifted,f.fetcher),{code:'invalid_response'});
    assert.deepEqual(f.settings.requests,[]);
    const id=await finishBitlyOAuth(f.env,f.session,callback,f.fetcher);
    assert.ok(id);
    await assert.rejects(finishBitlyOAuth(f.env,f.session,callback,f.fetcher),{code:'invalid_response'});
    assert.deepEqual(f.settings.requests,[api+'/oauth/access_token',api+'/v4/user']);
    const {encrypted,grant}=await f.saved(id);
    assert.equal(grant.transport,'bitly-oauth');
    assert.equal(grant.account,await digestToken('bitly-user:fixture-user'));
    assert.equal(grant.accessToken,token);
    assert.equal(grant.refreshToken,undefined);
    assert.ok(!encrypted.includes(clientSecret)&&!encrypted.includes(token));
    assert.doesNotMatch(JSON.stringify(grant),/fixture-user|fixture@example/);
  }finally{f.db.close();}
});

test('Bitly OAuth rejects unexpected token responses and preserves the previous grant after account mismatch',async()=>{
  const f=await fixture();
  try{
    f.settings.wrongContentType=true;
    await assert.rejects(finishBitlyOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
    f.settings.wrongContentType=false;f.settings.identity='unrelated-user';
    await assert.rejects(finishBitlyOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n,0);
    f.settings.identity=f.settings.login;
    const id=await finishBitlyOAuth(f.env,f.session,await f.start(),f.fetcher);
    assert.ok(id);
    const previous=await f.saved(id);
    f.settings.identity=f.settings.login='another-user';
    await assert.rejects(finishBitlyOAuth(f.env,f.session,await f.start(id),f.fetcher),{code:'unauthorized'});
    assert.equal((await f.saved(id)).encrypted,previous.encrypted);
  }finally{f.db.close();}
});
