import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import {createToken,decryptCredentials,digestToken,encryptCredentials} from '../../../packages/core/src/security.ts';
import {beginCloudConvertOAuth,collectCloudConvertOAuth,finishCloudConvertOAuth} from '../src/lib/server/cloudconvert-oauth.ts';
import {ReauthorizationRequired} from '../src/lib/server/outbound-oauth-store.ts';

const issuer='https://cloudconvert.com',api='https://api.cloudconvert.com';
const origin='https://app.example.invalid',clientId='42',secret='client-fixture-secret';
const callbackPath='/oauth/callback/cloudconvert';
async function fixture(){
  const sqlite=new DatabaseSync(':memory:');
  for(const file of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql','0103_workspace_outbound_oauth.sql']){
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/'+file,import.meta.url),'utf8'));
  }
  const key=createToken(),session=createToken();
  sqlite.prepare("INSERT INTO admin VALUES (1,'hash',?,'en','UTC','USD','today')").run(origin);
  sqlite.prepare('INSERT INTO sessions VALUES (?,1,?)').run(await digestToken(session),Date.now()+60_000);
  function prepare(sql:string,args:SQLInputValue[]=[]){
    const stmt=sqlite.prepare(sql);
    return {
      bind:(...values:SQLInputValue[])=>prepare(sql,values),
      first:async(column?:string)=>{
        const row=stmt.get(...args);
        return column?row?.[column]??null:row??null;
      },
      run:async()=>({meta:stmt.run(...args)})
    };
  }
  const env={DB:{prepare,batch:(rows:ReturnType<typeof prepare>[])=>Promise.all(rows.map(row=>row.run()))},
    DATA_ENCRYPTION_KEY_V1:key} as unknown as Env;
  const reads:string[]=[];
  const settings={scope:'user.read task.read',user:1234,withRenewal:true,tokenCount:0};
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    const headers=new Headers(init?.headers);
    assert.equal(init?.redirect,'manual');
    assert.equal(init?.credentials,'omit');
    if(url.origin+url.pathname===issuer+'/oauth/token'){
      assert.equal(init?.method,'POST');
      assert.equal(url.search,'');
      assert.ok(!headers.has('authorization'));
      const form=new URLSearchParams(String(init?.body));
      assert.deepEqual([form.get('client_id'),form.get('client_secret')],[clientId,secret]);
      assert.ok(!form.has('code_verifier'));
      if(form.get('grant_type')==='authorization_code'){
        assert.equal(form.get('code'),'fixture-code');
        assert.equal(form.get('redirect_uri'),origin+callbackPath);
      }else{
        assert.equal(form.get('grant_type'),'refresh_token');
        assert.equal(form.get('refresh_token'),'refresh-'+settings.tokenCount);
      }
      const token=++settings.tokenCount;
      return Response.json({token_type:'Bearer',access_token:'access-'+token,scope:settings.scope,expires_in:120,
        ...(settings.withRenewal?{refresh_token:'refresh-'+token}:{})});
    }
    assert.equal(url.origin,api);
    reads.push(url.pathname);
    assert.equal(headers.get('authorization'),'Bearer access-'+settings.tokenCount);
    if(url.pathname==='/v2/users/me')return Response.json({data:{credits:0,id:settings.user,email:'private@example.invalid'}});
    assert.ok(['/v2/jobs','/v2/tasks'].includes(url.pathname));
    return new Response(null,{status:403});
  };
  async function start(reconnect?:string){
    const authorization=new URL(await beginCloudConvertOAuth(env,session,origin,'fixture',clientId,secret,reconnect));
    assert.equal(authorization.origin+authorization.pathname,issuer+'/oauth/authorize');
    assert.deepEqual(Object.fromEntries(authorization.searchParams),{client_id:clientId,redirect_uri:origin+callbackPath,
      response_type:'code',state:authorization.searchParams.get('state'),scope:'user.read task.read'});
    return new URL(origin+callbackPath+'?'+new URLSearchParams({code:'fixture-code',state:authorization.searchParams.get('state')!}));
  }
  async function saved(id:string){
    const encrypted=String(sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
    return {encrypted,grant:await decryptCredentials(key,id,encrypted)};
  }
  async function expire(id:string){
    const {grant}=await saved(id);
    const encrypted=await encryptCredentials(key,id,{...grant,expiresAt:String(Date.now()-100)});
    sqlite.prepare('UPDATE credentials SET encrypted=? WHERE connection_id=?').run(encrypted,id);
    return saved(id);
  }
  return {sqlite,key,env,fetcher,settings,start,saved,session,expire,reads};
}

test('CloudConvert verifies a confidential authorization once and refreshes behind the same account binding',async()=>{
  const f=await fixture();
  try{
    const cb=await f.start();
    await assert.rejects(finishCloudConvertOAuth(f.env,createToken(),cb,f.fetcher));
    const wrong=new URL(cb);wrong.searchParams.set('iss','https://example.invalid');
    await assert.rejects(finishCloudConvertOAuth(f.env,f.session,wrong,f.fetcher));
    assert.equal(f.settings.tokenCount,0);
    const id=await finishCloudConvertOAuth(f.env,f.session,cb,f.fetcher);
    assert.ok(id);
    await assert.rejects(finishCloudConvertOAuth(f.env,f.session,cb,f.fetcher));
    const {encrypted,grant}=await f.expire(id);
    assert.ok(![secret,'access-1','refresh-1'].some(material=>encrypted.includes(material)));
    assert.ok(!JSON.stringify(grant).includes('private@example.invalid'));
    const page=await collectCloudConvertOAuth(f.env,id,encrypted,grant,'2026-12-01T09:00:00Z',f.fetcher);
    assert.equal(page.observations.find(point=>point.metricId==='cloudconvert.remaining_credits')?.value,'0');
    assert.equal(f.settings.tokenCount,2);
    assert.equal((await f.saved(id)).grant.refreshToken,'refresh-2');
    const reconnect=await f.start(id);
    f.settings.user=4321;
    await assert.rejects(finishCloudConvertOAuth(f.env,f.session,reconnect,f.fetcher),{code:'unauthorized'});
    assert.equal((await f.saved(id)).grant.refreshToken,'refresh-2');
  }finally{f.sqlite.close();}
});

test('CloudConvert rejects scope expansion and requires reauthorization when no refresh grant exists',async()=>{
  const f=await fixture();
  try{
    const bad=await f.start();
    f.settings.scope='user.read task.write';
    await assert.rejects(finishCloudConvertOAuth(f.env,f.session,bad,f.fetcher),{code:'invalid_response'});
    assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM credentials').get()?.n,0);
    f.settings.scope='user.read';f.settings.withRenewal=false;
    const id=await finishCloudConvertOAuth(f.env,f.session,await f.start(),f.fetcher);
    assert.ok(id);
    const {encrypted,grant}=await f.expire(id);
    await assert.rejects(collectCloudConvertOAuth(f.env,id,encrypted,grant,'2026-12-01T09:00:00Z',f.fetcher),ReauthorizationRequired);
    assert.equal(f.settings.tokenCount,2);
  }finally{f.sqlite.close();}
});

test('CloudConvert binds routine snapshots to the authorized user and omits work reads when consent only granted user.read',async()=>{
  const f=await fixture();
  try{
    f.settings.scope='user.read';f.settings.withRenewal=false;
    const id=await finishCloudConvertOAuth(f.env,f.session,await f.start(),f.fetcher);
    assert.ok(id);
    const {encrypted,grant}=await f.saved(id);
    f.reads.length=0;
    const page=await collectCloudConvertOAuth(f.env,id,encrypted,grant,'2026-12-01T09:00:00Z',f.fetcher);
    assert.deepEqual(f.reads,['/v2/users/me']);
    assert.deepEqual(page.observations.map(point=>point.metricId),['cloudconvert.remaining_credits']);
    assert.ok(page.sources?.some(source=>source.id==='cloudconvert-tasks'&&source.error==='unauthorized'));
    f.settings.user=4321;
    f.reads.length=0;
    await assert.rejects(collectCloudConvertOAuth(f.env,id,encrypted,grant,'2026-12-01T09:00:00Z',f.fetcher),ReauthorizationRequired);
    assert.deepEqual(f.reads,['/v2/users/me']);
    assert.equal(f.settings.tokenCount,1);
  }finally{f.sqlite.close();}
});
