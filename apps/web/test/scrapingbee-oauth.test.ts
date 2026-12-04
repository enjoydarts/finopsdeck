import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken,decryptCredentials,digestToken,encryptCredentials} from '../../../packages/core/src/security.ts';
import {beginScrapingBeeOAuth,collectScrapingBeeOAuth,finishScrapingBeeOAuth,revokeScrapingBeeOAuth} from '../src/lib/server/scrapingbee-oauth.ts';

const origin='https://app.example.invalid',issuer='https://mcp.scrapingbee.com',resource=issuer+'/mcp';
const callback=origin+'/oauth/callback/scrapingbee';
const client='public-client-fixture',at='2026-12-01T09:00:00Z';
const usage={max_api_credit:100,used_api_credit:4,max_concurrency:10,current_concurrency:0};
const tool={name:'get_scrapingbee_usage',inputSchema:{type:'object',properties:{},additionalProperties:false},
  outputSchema:{type:'object',additionalProperties:true},
  annotations:{title:'ScrapingBee usage',readOnlyHint:true,destructiveHint:false,openWorldHint:false}};

async function fixture(){
  const sqlite=new DatabaseSync(':memory:');
  for(const file of ['0001_initial.sql','0010_outbound_oauth.sql','0095_workspace_owner.sql',
    '0096_workspace_member_sessions.sql','0100_workspace_mcp_issuers.sql','0103_workspace_outbound_oauth.sql']){
    sqlite.exec(readFileSync(new URL('../../../packages/db/migrations/'+file,import.meta.url),'utf8'));
  }
  const domainKey=createToken(),session=createToken();
  sqlite.prepare("INSERT INTO admin VALUES (1,'hash',?,'en','UTC','USD','today')").run(origin);
  sqlite.prepare('INSERT INTO sessions VALUES (?,1,?)').run(await digestToken(session),Date.now()+60_000);
  function prepare(sql:string,args:SQLInputValue[]=[]){
    const stmt=sqlite.prepare(sql);
    return {bind:(...values:SQLInputValue[])=>prepare(sql,values),
      first:async(column?:string)=>{const row=stmt.get(...args);return column?row?.[column]??null:row??null;},
      run:async()=>({meta:stmt.run(...args)})};
  }
  const env={DB:{prepare,batch:(rows:ReturnType<typeof prepare>[])=>Promise.all(rows.map(row=>row.run()))},
    DATA_ENCRYPTION_KEY_V1:domainKey} as unknown as Env;
  let challenge='';
  const settings={truncateEvent:false,invalidGrant:false,expires:120,tokenCount:0,registration:0,scope:'mcp',toolMode:'normal',refreshRate:false,accessDenied:false,
    events:[] as string[],revoked:[] as string[]};
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input)),headers=new Headers(init?.headers);
    assert.equal(url.origin,issuer);
    assert.equal(url.search,'');
    assert.equal(init?.redirect,'manual');
    assert.equal(init?.credentials,'omit');
    assert.equal(init?.cache,'no-store');
    if(url.pathname==='/mcp'){
      assert.equal(init?.method,'POST');
      assert.equal(headers.get('authorization'),'Bearer fixture-access-'+settings.tokenCount);
      if(settings.accessDenied)return new Response(null,{status:401});
      const method=JSON.parse(String(init?.body));
      settings.events.push(method.method);
      if(method.method==='notifications/initialized')return new Response(null,{status:202});
      let result;
      if(method.method==='initialize'){
        result={protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'ScrapingBee',version:'2.3.1'}};
      }else if(method.method==='tools/list'){
        result={tools:[{...tool,name:'synthetic-other-tool'},settings.toolMode==='badSchema'?
          {...tool,inputSchema:{...tool.inputSchema,properties:{url:{type:'string'}}}}:tool]};
      }else{
        assert.equal(method.method,'tools/call');
        assert.deepEqual(method.params,{name:'get_scrapingbee_usage',arguments:{}});
        result=settings.toolMode==='text'?{content:[{type:'text',text:JSON.stringify(usage)}]}:{
          structuredContent:usage,content:[{type:'text',text:JSON.stringify(settings.toolMode==='disagree'?{...usage,used_api_credit:8}:usage)}]
        };
      }
      return new Response('event: message\r\nid: '+method.id+'\r\ndata: '+JSON.stringify({jsonrpc:'2.0',id:method.id,result})+
        (settings.truncateEvent && method.method==='tools/call'?'':'\r\n\r\n'),
        {headers:{'content-type':'text/event-stream'}});
    }
    assert.equal(headers.has('authorization'),false);
    if(url.pathname==='/.well-known/oauth-protected-resource'){
      assert.equal(init?.method,'GET');
      return Response.json({resource,authorization_servers:[issuer],scopes_supported:['mcp'],bearer_methods_supported:['header']});
    }
    if(url.pathname==='/.well-known/oauth-authorization-server'){
      assert.equal(init?.method,'GET');
      return Response.json({issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',
        registration_endpoint:issuer+'/register',revocation_endpoint:issuer+'/revoke',response_types_supported:['code'],
        grant_types_supported:['authorization_code','refresh_token'],code_challenge_methods_supported:['S256'],
        token_endpoint_auth_methods_supported:['none'],scopes_supported:['mcp'],
        authorization_response_iss_parameter_supported:true,revocation_endpoint_auth_methods_supported:['none']});
    }
    if(url.pathname==='/register'){
      assert.equal(init?.method,'POST');
      settings.registration++;
      const body=JSON.parse(String(init?.body));
      assert.deepEqual(body,{client_name:'FinOpsDeck',redirect_uris:[callback],token_endpoint_auth_method:'none',
        grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:'mcp'});
      return Response.json({...body,client_id:client},{status:201});
    }
    const body=new URLSearchParams(String(init?.body));
    assert.equal(init?.method,'POST');
    assert.equal(body.get('client_id'),client);
    if(url.pathname==='/revoke'){
      settings.revoked.push(body.get('token')!);
      return new Response(null,{status:200});
    }
    assert.equal(url.pathname,'/token');
    assert.equal(body.get('resource'),resource);
    if(body.get('grant_type')==='authorization_code'){
      assert.equal(body.get('code'),'fixture-code');
      assert.equal(body.get('redirect_uri'),callback);
      assert.equal(await digestToken(body.get('code_verifier')!),challenge);
    }else{
      assert.equal(body.get('grant_type'),'refresh_token');
      assert.equal(body.get('refresh_token'),'fixture-refresh-'+settings.tokenCount);
      if(settings.refreshRate)return new Response(null,{status:429,headers:{'retry-after':'60'}});
    }
    const n=++settings.tokenCount;
    return Response.json({access_token:'fixture-access-'+n,refresh_token:'fixture-refresh-'+n,
      token_type:'Bearer',scope:settings.scope,expires_in:settings.expires,
      ...(settings.invalidGrant?{error:'invalid_grant'}:{})});
  };
  async function start(){
    const url=new URL(await beginScrapingBeeOAuth(env,session,origin,'fixture',undefined,fetcher));
    assert.equal(url.origin+url.pathname,issuer+'/authorize');
    assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    assert.equal(url.searchParams.get('resource'),resource);
    assert.equal(url.searchParams.get('redirect_uri'),callback);
    assert.equal(url.searchParams.get('scope'),'mcp');
    challenge=url.searchParams.get('code_challenge')!;
    return new URL(callback+'?'+new URLSearchParams({code:'fixture-code',state:url.searchParams.get('state')!,iss:issuer}));
  }
  async function saved(id:string){
    const encrypted=String(sqlite.prepare('SELECT encrypted FROM credentials WHERE connection_id=?').get(id)?.encrypted);
    return {encrypted,grant:await decryptCredentials(domainKey,id,encrypted)};
  }
  async function expire(id:string){
    const {grant}=await saved(id);
    const encrypted=await encryptCredentials(domainKey,id,{...grant,expiresAt:String(Date.now()-10)});
    sqlite.prepare('UPDATE credentials SET encrypted=? WHERE connection_id=?').run(encrypted,id);
    return saved(id);
  }
  return {sqlite,env,session,fetcher,settings,start,saved,expire};
}

test('ScrapingBee approves a fixed DCR and PKCE browser flow and renews the encrypted usage-only grant',async()=>{
  const f=await fixture();
  try{
    const cb=await f.start();
    const wrong=new URL(cb);wrong.searchParams.set('iss','https://other.example.invalid');
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,wrong,f.fetcher),{code:'invalid_response'});
    const missing=new URL(cb);missing.searchParams.delete('iss');
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,missing,f.fetcher),{code:'invalid_response'});
    assert.equal(f.settings.tokenCount,0);
    const id=await finishScrapingBeeOAuth(f.env,f.session,cb,f.fetcher);
    assert.ok(id);
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,cb,f.fetcher),{code:'invalid_response'});
    assert.deepEqual(f.settings.events,['initialize','notifications/initialized','tools/list','tools/call']);
    const {encrypted,grant}=await f.expire(id);
    assert.equal(encrypted.includes('fixture-access-1'),false);
    assert.equal(grant.account,undefined);
    f.settings.toolMode='text';
    f.settings.refreshRate=true;
    await assert.rejects(collectScrapingBeeOAuth(f.env,id,encrypted,grant,at,f.fetcher),{code:'rate_limited'});
    f.settings.refreshRate=false;
    const page=await collectScrapingBeeOAuth(f.env,id,encrypted,grant,at,f.fetcher);
    assert.ok(page.observations.some(point=>point.metricId==='scrapingbee.remaining_credits'&&point.value==='96'));
    const renewed=await f.saved(id);
    assert.equal(renewed.grant.refreshToken,'fixture-refresh-2');
    assert.ok(await revokeScrapingBeeOAuth(renewed.grant,f.fetcher));
    assert.deepEqual(f.settings.revoked.sort(),['fixture-access-2','fixture-refresh-2']);
    await assert.rejects(beginScrapingBeeOAuth(f.env,f.session,origin,'fixture',id,f.fetcher),{code:'invalid_response'});
  }finally{f.sqlite.close();}
});

test('ScrapingBee never calls a schema-changed tool or accepts conflicting outputs and scopes',async()=>{
  const f=await fixture();
  try{
    f.settings.scope='mcp other';
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
    assert.equal(f.settings.events.length,0);
    f.settings.scope='mcp';
    f.settings.toolMode='badSchema';
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
    assert.ok(!f.settings.events.includes('tools/call'));
    f.settings.toolMode='disagree';
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n,0);
    f.settings.toolMode='normal';
    f.settings.truncateEvent=true;
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n,0);
    assert.equal(f.settings.registration,1);
  }finally{f.sqlite.close();}
});

test('ScrapingBee revokes malformed or unsuccessful exchanges without saving the grant',async()=>{
  const f=await fixture();
  try{
    f.settings.invalidGrant=true;
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
    f.settings.invalidGrant=false;
    f.settings.expires=1.5;
    await assert.rejects(finishScrapingBeeOAuth(f.env,f.session,await f.start(),f.fetcher),{code:'invalid_response'});
    assert.equal(f.settings.events.length,0);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM credentials').get()?.n,0);
    assert.deepEqual(f.settings.revoked.sort(),[
      'fixture-access-1','fixture-access-2','fixture-refresh-1','fixture-refresh-2'
    ]);
  }finally{f.sqlite.close();}
});
