import { createProviderHttp, decimal, object, ProviderError } from '../../../../../packages/plugin-sdk/src/index.ts';
import { parseLosslessJson } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { findProvider } from '../../../../../packages/providers/src/catalog.ts';
import { collectBrevoPage, readBrevoOrg } from '../../../../../packages/providers/brevo/adapter.ts';
import { collectResendPage } from '../../../../../packages/providers/resend/adapter.ts';
import { decodeUsage } from '../../../../../packages/providers/resend/data.ts';
import { beginOAuthAttempt, consumeOAuthAttempt, oauthToken, ReauthorizationRequired, rotateOAuthGrant, saveOAuthGrant } from './outbound-oauth-store.ts';
import { readBoundedBody } from './request-body.ts';

const providers = {
  brevo:{id:'brevo',issuer:'https://oauth.brevo.com/realms/partner',name:'Brevo',
    scopes:['account:read','transactional.email:read','transactional.sms:read'], lifetime:3600},
  resend:{id:'resend',issuer:'https://api.resend.com',name:'Resend',scopes:['full_access'],lifetime:900}
} as const;
export type EmailOAuthId = keyof typeof providers;
type Values = Record<string,string>;
type Client = {clientId:string;clientSecret?:string};
const invalid = () => new ProviderError('invalid_response');
const denied = () => new ReauthorizationRequired();

export function isEmailOAuthId(id:string): id is EmailOAuthId {
  return Object.hasOwn(providers,id);
}

function checkedClient(id:EmailOAuthId,clientId:unknown,clientSecret:unknown):Client {
  const validId=id==='brevo' ? /^[A-Za-z0-9_-]{8,128}$/ : /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
  if(typeof clientId!=='string'||!validId.test(clientId)||
    (clientSecret!=null&&clientSecret!==''&&!oauthToken(clientSecret))||id==='resend'&&!oauthToken(clientSecret))throw invalid();
  return {clientId,...(oauthToken(clientSecret)?{clientSecret}:{})};
}

export async function beginEmailOAuth(id:EmailOAuthId,env:Env,session:unknown,origin:string,label:string,
  clientId:unknown,clientSecret:unknown,reconnectId?:string) {
  if(id==='resend'&&reconnectId)throw invalid();
  let confidentialBrevo=false;
  const spec=providers[id];
  const params=await beginOAuthAttempt(spec,env,session,origin,label,reconnectId,async (_uri,previous)=>{
    const client=previous ? checkedClient(id,previous.clientId,previous.clientSecret) : checkedClient(id,clientId,clientSecret);
    confidentialBrevo=id==='brevo'&&Boolean(client.clientSecret);
    return client;
  });
  const query=new URLSearchParams({...params,scope:spec.scopes.join(' ')});
  if(confidentialBrevo){
    query.delete('code_challenge');
    query.delete('code_challenge_method');
  }
  const location=new URL(spec.issuer+'/oauth/authorize');
  location.search=query.toString();
  return location.href;
}

async function request(id:EmailOAuthId,operation:'token'|'revoke',client:Client,params:Values,fetcher:typeof fetch) {
  const body=new URLSearchParams(params);
  const headers:Record<string,string>={accept:'application/json'};
  if(id==='resend'){
    if(!client.clientSecret)throw invalid();
    headers.authorization='Basic '+btoa(client.clientId+':'+client.clientSecret);
  }else{
    body.set('client_id',client.clientId);
    if(client.clientSecret){
      body.delete('code_verifier');
      body.set('client_secret',client.clientSecret);
    }
  }
  return fetcher(providers[id].issuer+'/oauth/'+operation,{method:'POST',headers,body,redirect:'manual',credentials:'omit',
    cache:'no-store',signal:AbortSignal.timeout(8_000)});
}

export async function revokeEmailOAuth(id:EmailOAuthId,values:Values,fetcher:typeof fetch=fetch):Promise<boolean> {
  if(values.transport!==id+'-oauth'||!oauthToken(values.refreshToken))return false;
  try{
    const response=await request(id,'revoke',checkedClient(id,values.clientId,values.clientSecret),
      {token:values.refreshToken,token_type_hint:'refresh_token'},fetcher);
    try{return response.status===200||response.status===204;}
    finally{await response.body?.cancel().catch(()=>{});}
  }catch{return false;}
}

async function exchange(id:EmailOAuthId,client:Client,params:Values,fetcher:typeof fetch):Promise<Values> {
  const response=await request(id,'token',client,params,fetcher);
  try{
    if(response.status!==200)throw new ProviderError(response.status===429?'rate_limited':'upstream_error',undefined,response.status);
    if(response.headers.get('content-type')?.split(';')[0]?.trim()!=='application/json')throw invalid();
    const bytes=await readBoundedBody(response,32*1024);
    if(!bytes)throw new ProviderError('response_too_large');
    const data=object(parseLosslessJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes),{rejectDuplicateKeys:true}));
    const refresh=data.refresh_token??(id==='brevo'?params.refresh_token:undefined);
    try{
      const expiresIn=Number(decimal(data.expires_in,true));
      const granted=typeof data.scope==='string'?data.scope.trim().split(/\s+/):[];
      const scopes:readonly string[]=providers[id].scopes;
      if(!oauthToken(data.access_token)||!oauthToken(refresh)||id==='resend'&&refresh===params.refresh_token||
        typeof data.token_type!=='string'||data.token_type.toLowerCase()!=='bearer'||
        granted.length!==scopes.length||new Set(granted).size!==scopes.length||scopes.some(scope=>!granted.includes(scope))||
        !Number.isSafeInteger(expiresIn)||expiresIn<1||expiresIn>providers[id].lifetime)throw invalid();
      return {transport:id+'-oauth',...client,accessToken:data.access_token,refreshToken:refresh,expiresAt:String(Date.now()+expiresIn*1000)};
    }catch(cause){
      if(oauthToken(data.refresh_token)&&data.refresh_token!==params.refresh_token){
        await revokeEmailOAuth(id,{transport:id+'-oauth',...client,refreshToken:data.refresh_token},fetcher);
      }
      throw cause;
    }
  }finally{if(!response.body?.locked)await response.body?.cancel().catch(()=>{});}
}

export async function finishEmailOAuth(id:EmailOAuthId,env:Env,session:unknown,callback:URL,fetcher:typeof fetch=fetch) {
  if(callback.searchParams.has('code')&&callback.searchParams.has('error'))throw invalid();
  const result=await consumeOAuthAttempt(providers[id],env,session,callback,false);
  if(!result){
    if(callback.searchParams.get('error')!=='access_denied')throw invalid();
    return null;
  }
  const grant=await exchange(id,checkedClient(id,result.clientId,result.clientSecret),result.params,fetcher);
  try{
    const manifest=findProvider(id)!;
    const access=grant.accessToken!;
    if(id==='brevo'){
      const account=await readBrevoOrg(manifest,access,fetcher);
      if(result.expectedAccount&&account!==result.expectedAccount)throw denied();
      grant.account=account;
    }else{
      const usage=await createProviderHttp(manifest,{auth:'bearer',path:'/usage'},{apiKey:access},fetcher).get();
      decodeUsage(usage,new Date().toISOString());
    }
    return await saveOAuthGrant(env,providers[id],result.attempt,grant);
  }catch(cause){
    await revokeEmailOAuth(id,grant,fetcher);
    throw cause;
  }
}

export async function collectEmailOAuth(id:EmailOAuthId,env:Env,connectionId:string,encrypted:string,values:Values,
  at:string,fetcher:typeof fetch=fetch,receivedAt?:()=>string,date?:string) {
  const manifest=findProvider(id)!;
  const collect=(grant:Values)=>{
    if(grant.transport!==id+'-oauth'||!oauthToken(grant.accessToken))throw denied();
    const credentials={apiKey:grant.accessToken};
    if(id==='resend')return collectResendPage(manifest,credentials,at,fetcher,undefined,date,receivedAt);
    if(!grant.account)throw denied();
    return collectBrevoPage(manifest,credentials,at,fetcher,date,receivedAt,{expectedOrg:grant.account});
  };
  if(Number(values.expiresAt)>Date.now()+60_000){
    try{return await collect(values);}
    catch(cause){
      if(!(cause instanceof ProviderError)||cause.code!=='unauthorized')throw cause;
      if(cause.httpStatus!==401)throw denied();
    }
  }
  const refreshed=await rotateOAuthGrant(env,connectionId,encrypted,async()=>{
    if(values.transport!==id+'-oauth'||!oauthToken(values.refreshToken))throw invalid();
    const client=checkedClient(id,values.clientId,values.clientSecret);
    const grant=await exchange(id,client,{grant_type:'refresh_token',refresh_token:values.refreshToken},fetcher);
    return {...grant,...(values.account?{account:values.account}:{})};
  },grant=>revokeEmailOAuth(id,grant,fetcher));
  try{return await collect(refreshed);}
  catch(cause){if(cause instanceof ProviderError&&cause.code==='unauthorized')throw denied();throw cause;}
}
