import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import {createToken,decryptCredentials,digestToken} from '../../../packages/core/src/security.ts';
import {beginSumologicOAuth,collectSumologicOAuth,finishSumologicOAuth} from '../src/lib/server/sumologic-oauth.ts';
import {ReauthorizationRequired} from '../src/lib/server/outbound-oauth-store.ts';

async function database() {
  const sqlite=new DatabaseSync(':memory:');
  for (const file of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql','0103_workspace_outbound_oauth.sql']) {
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/'+file,import.meta.url),'utf8'));
  }
  const origin='https://app.example.test';
  sqlite.prepare("INSERT INTO admin VALUES (1,'hash',?,'en','UTC','USD','today')").run(origin);
  const session=createToken(),key=createToken();
  sqlite.prepare('INSERT INTO sessions VALUES (?,1,?)').run(await digestToken(session),Date.now()+60_000);
  function prepare(sql:string,args:SQLInputValue[]=[]){
    const stmt=sqlite.prepare(sql);
    return {
      bind:(...values:SQLInputValue[])=>prepare(sql,values),
      first:async(column?:string)=>{
        const row=stmt.get(...args);
        return column?(row?.[column]??null):(row??null);
      },
      run:async()=>({meta:stmt.run(...args)})
    };
  }
  const env={DB:{prepare,batch:(statements:ReturnType<typeof prepare>[])=>Promise.all(statements.map(s=>s.run()))},
    DATA_ENCRYPTION_KEY_V1:key} as unknown as Env;
  return {sqlite,env,key,origin,session};
}
const client='sumo-fixture-client',secret='test+secret/1=',baseline='viewAccountOverview';
const status={pricingModel:'credits',planType:'Paid',canUpdatePlan:false,applicationUse:'ALLOWED',totalCredits:75};

async function fixture(region:'eu'|'us2'='eu'){
  const db=await database(),site='api.'+region+'.sumologic.com',issuer='https://service.'+region+'.sumologic.com';
  const resource='https://'+site,redirect=db.origin+'/oauth/callback/sumologic';
  const settings={advertised:[baseline,'viewFields','manageFields'],granted:baseline+' viewFields',expiresIn:300};
  let challenge='',exchanges=0,refreshes=0,accountReads=0;
  const metadataReads:string[]=[];
  const fetcher:typeof fetch=async(input,init)=>{
    const url=String(input),headers=new Headers(init?.headers);
    assert.equal(init?.redirect,'manual');assert.equal(init?.credentials,'omit');
    if (url===issuer+'/.well-known/oauth-authorization-server'||url===resource+'/.well-known/oauth-protected-resource') {
      assert.equal(headers.has('authorization'),false);
      metadataReads.push(url);
      return Response.json(url.startsWith(issuer)?{issuer,authorization_endpoint:issuer+'/oauth2/authorize',token_endpoint:issuer+'/oauth2/token',
        token_endpoint_auth_methods_supported:['client_secret_basic','client_secret_post','none'],response_types_supported:['code'],
        grant_types_supported:['authorization_code','client_credentials','refresh_token'],code_challenge_methods_supported:['S256']}:
        {resource,authorization_servers:[issuer],scopes_supported:settings.advertised});
    }
    if (url===issuer+'/oauth2/token'){
      assert.equal(init?.method,'POST');
      assert.equal(headers.get('authorization'),'Basic '+btoa(client+':'+encodeURIComponent(secret)));
      const form=new URLSearchParams(String(init.body));
      assert.ok(!form.has('client_secret'));
      if (form.get('grant_type')==='authorization_code'){
        assert.equal(form.get('redirect_uri'),redirect);assert.equal(form.get('code'),'fixture-code');
        assert.equal(await digestToken(form.get('code_verifier')!),challenge);exchanges++;
      }else{
        assert.equal(form.get('grant_type'),'refresh_token');assert.equal(form.get('refresh_token'),'refresh-'+refreshes);
        refreshes++;
      }
      return Response.json({token_type:'Bearer',scope:settings.granted,expires_in:settings.expiresIn,
        access_token:'access-'+refreshes,refresh_token:'refresh-'+refreshes});
    }
    assert.ok(url.startsWith(resource+'/api/'));assert.equal(headers.get('authorization'),'Bearer access-'+refreshes);
    if (url===resource+'/api/v1/account/status'){accountReads++;return Response.json(status);}
    return new Response(null,{status:403});
  };
  async function start(){
    const url=new URL(await beginSumologicOAuth(db.env,db.session,db.origin,'Fixture',site,client,secret,fetcher));
    assert.equal(url.origin+url.pathname,issuer+'/oauth2/authorize');
    assert.equal(url.searchParams.get('client_id'),client);assert.equal(url.searchParams.get('redirect_uri'),redirect);
    assert.equal(url.searchParams.get('response_type'),'code');assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    assert.ok(!url.searchParams.has('client_secret'));assert.ok(!url.href.includes(secret));
    const actual=url.searchParams.get('scope')!.split(' ').sort();
    assert.deepEqual(actual,settings.advertised.filter(s=>s.startsWith('view')).sort());
    challenge=url.searchParams.get('code_challenge')!;
    const callback=new URL(redirect);
    callback.search=new URLSearchParams({state:url.searchParams.get('state')!,code:'fixture-code',iss:issuer}).toString();
    return callback;
  }
  async function saved(id:string){
    const ciphertext=String(db.sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)!.encrypted);
    return {ciphertext,grant:await decryptCredentials(db.key,id,ciphertext)};
  }
  return {...db,site,issuer,resource,settings,fetcher,start,saved,metadataReads,counts:()=>({exchanges,refreshes,accountReads})};
}

test('Sumo Logic pins both discovery responses, PKCE and confidential token exchange to the selected regional deployment',async()=>{
  for (const region of ['eu','us2'] as const){
    const f=await fixture(region),callback=await f.start();
    assert.deepEqual(f.metadataReads.sort(),[f.resource+'/.well-known/oauth-protected-resource',f.issuer+'/.well-known/oauth-authorization-server'].sort());
    const issued=f.sqlite.prepare('SELECT state_hash,session_hash,issuer,redirect_uri,encrypted FROM outbound_oauth_attempts').get()!;
    assert.equal(issued.state_hash,await digestToken(callback.searchParams.get('state')!));
    assert.equal(issued.session_hash,await digestToken(f.session));assert.equal(issued.issuer,f.issuer);
    assert.equal(issued.redirect_uri,callback.origin+callback.pathname);assert.ok(!String(issued.encrypted).includes(secret));
    for(const alter of [(u:URL)=>{u.hostname='other.example.test';},(u:URL)=>{u.pathname='/oauth/callback/bird';},
      (u:URL)=>u.searchParams.set('iss','https://service.jp.sumologic.com'),(u:URL)=>u.searchParams.set('state',createToken()),
      (u:URL)=>u.searchParams.append('state',createToken()),(u:URL)=>u.searchParams.set('error','access_denied')]){
      const wrong=new URL(callback);alter(wrong);await assert.rejects(finishSumologicOAuth(f.env,f.session,wrong,f.fetcher));
    }
    await assert.rejects(finishSumologicOAuth(f.env,createToken(),callback,f.fetcher));
    assert.equal(f.counts().exchanges,0);
    const before=Date.now(),id=await finishSumologicOAuth(f.env,f.session,callback,f.fetcher);assert.ok(id);
    await assert.rejects(finishSumologicOAuth(f.env,f.session,callback,f.fetcher));
    assert.deepEqual(f.counts(),{exchanges:1,refreshes:0,accountReads:1});
    const {ciphertext,grant}=await f.saved(id);
    assert.ok(!['access-0','refresh-0',secret].some(value=>ciphertext.includes(value)));
    assert.deepEqual([grant.site,grant.transport,grant.clientId,grant.clientSecret,grant.accessToken,grant.refreshToken],
      [f.site,'sumologic-oauth',client,secret,'access-0','refresh-0']);
    assert.ok(Number(grant.expiresAt)>=before+300_000&&Number(grant.expiresAt)<=Date.now()+300_000);
    f.sqlite.close();
  }
});

test('Sumo Logic rejects unrecognized deployments, cross-region discovery, missed base scope, denial and expired attempts',async()=>{
  const f=await fixture();
  let calls=0;
  await assert.rejects(beginSumologicOAuth(f.env,f.session,f.origin,'Test','api.eu.sumologic.com.invalid',client,secret,async()=>{
    calls++;return Response.json({});
  }));
  assert.equal(calls,0);
  for(const field of ['issuer','token_endpoint','resource','authorization_servers','code_challenge_methods_supported','token_endpoint_auth_methods_supported']){
    const read:typeof fetch=async(input,init)=>{
      const raw=await f.fetcher(input,init),data=await raw.json() as Record<string,unknown>;
      if(field in data)data[field]=field==='authorization_servers'?['https://service.jp.sumologic.com']:
        field.endsWith('supported')?['none']:'https://service.jp.sumologic.com';
      return Response.json(data);
    };
    await assert.rejects(beginSumologicOAuth(f.env,f.session,f.origin,'Test',f.site,client,secret,read));
  }
  f.settings.advertised=['viewFields'];
  await assert.rejects(beginSumologicOAuth(f.env,f.session,f.origin,'Test',f.site,client,secret,f.fetcher));
  f.settings.advertised=[baseline];f.settings.granted=baseline;
  const expired=await f.start();f.sqlite.exec('UPDATE outbound_oauth_attempts SET expires_at=0');
  await assert.rejects(finishSumologicOAuth(f.env,f.session,expired,f.fetcher));
  const denied=await f.start();denied.searchParams.delete('code');denied.searchParams.set('error','access_denied');
  assert.equal(await finishSumologicOAuth(f.env,f.session,denied,f.fetcher),null);
  assert.equal(f.counts().exchanges,0);f.sqlite.close();
});

test('Sumo Logic requires account access and binds granted permissions to requested scopes at authorization',async()=>{
  const f=await fixture();f.settings.advertised=[baseline];
  for(const granted of ['viewFields',baseline+' manageFields',baseline+' viewFields']){
    f.settings.granted=granted;
    await assert.rejects(finishSumologicOAuth(f.env,f.session,await f.start(),f.fetcher));
    assert.equal(f.counts().accountReads,0);
  }
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM connections').get()!.n,0);
  f.settings.granted=baseline;f.settings.expiresIn=301;
  await assert.rejects(finishSumologicOAuth(f.env,f.session,await f.start(),f.fetcher));
  assert.equal(f.counts().accountReads,0);f.sqlite.close();
});

test('Sumo Logic serializes one-time rotation for short-lived grants and rejects scope expansion on refresh',async()=>{
  const f=await fixture();f.settings.expiresIn=10;f.settings.granted=baseline;
  const id=(await finishSumologicOAuth(f.env,f.session,await f.start(),f.fetcher))!;
  const {ciphertext,grant}=await f.saved(id);
  const at=new Date().toISOString();
  const concurrent=await Promise.allSettled([1,2].map(()=>collectSumologicOAuth(f.env,id,ciphertext,grant,at,f.fetcher)));
  const completed=concurrent.filter(r=>r.status==='fulfilled');
  assert.equal(completed.length,1);
  assert.ok(completed[0]!.value.observations.some(o=>o.metricId==='sumologic.allocated_credits'&&o.value==='75'));
  assert.equal(f.counts().refreshes,1);
  const next=await f.saved(id);
  assert.notEqual(next.ciphertext,ciphertext);assert.equal(next.grant.accessToken,'access-1');assert.equal(next.grant.refreshToken,'refresh-1');
  f.settings.granted=baseline+' viewFields';
  await assert.rejects(collectSumologicOAuth(f.env,id,next.ciphertext,next.grant,at,f.fetcher),ReauthorizationRequired);
  assert.equal((await f.saved(id)).ciphertext,next.ciphertext);
  assert.equal(f.sqlite.prepare('SELECT reauthorize FROM outbound_oauth_grants WHERE connection_id=?').get(id)!.reauthorize,1);
  assert.equal(f.counts().refreshes,2);
  f.sqlite.close();
});
