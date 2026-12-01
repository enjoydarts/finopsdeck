import { createProviderHttp, decimal, object, parseLosslessJson, ProviderError } from '../../../../../packages/plugin-sdk/src/index.ts';
import { collectCloudConvertPage, cloudConvertAdapter } from '../../../../../packages/providers/cloudconvert/adapter.ts';
import { cloudConvertUserId } from '../../../../../packages/providers/cloudconvert/data.ts';
import { findProvider } from '../../../../../packages/providers/src/catalog.ts';
import { beginOAuthAttempt, consumeOAuthAttempt, oauthToken, ReauthorizationRequired, rotateOAuthGrant, saveOAuthGrant } from './outbound-oauth-store.ts';
import { readBoundedBody } from './request-body.ts';

const spec={id:'cloudconvert',issuer:'https://cloudconvert.com',name:'CloudConvert'} as const;
const scopes=['user.read','task.read'] as const;
const transport='cloudconvert-oauth';
const invalid=()=>new ProviderError('invalid_response');
type Values=Record<string,string>;
type Client={clientId:string;clientSecret:string};

function checkedClient(clientId:unknown,clientSecret:unknown):Client {
  if(typeof clientId!=='string'||!/^[A-Za-z0-9._~-]{1,128}$/.test(clientId)||!oauthToken(clientSecret))throw invalid();
  return {clientId,clientSecret};
}

export async function beginCloudConvertOAuth(env:Env,session:unknown,origin:string,label:string,clientId:unknown,
  clientSecret:unknown,reconnectId?:string) {
  const params=await beginOAuthAttempt(spec,env,session,origin,label,reconnectId,async(_uri,previous)=>
    previous?checkedClient(previous.clientId,previous.clientSecret):checkedClient(clientId,clientSecret));
  // The vendor's registered confidential client uses form-body credentials for the code grant.
  const {client_id,redirect_uri,response_type,state}=params;
  const url=new URL(spec.issuer+'/oauth/authorize');
  url.search=new URLSearchParams({client_id,redirect_uri,response_type,state,scope:scopes.join(' ')}).toString();
  return url.href;
}

function allowedScopes(value:string,maximum:readonly string[]) {
  const listed=value.trim().split(/\s+/);
  if(!listed.includes('user.read')||listed.length!==new Set(listed).size||listed.some(item=>!maximum.includes(item)))throw invalid();
  return listed;
}

async function exchange(client:Client,params:Values,fetcher:typeof fetch,maximum:readonly string[]):Promise<Values> {
  const body=new URLSearchParams();
  for(const [name,value] of Object.entries(params))if(name!=='code_verifier')body.set(name,value);
  body.set('client_id',client.clientId);
  body.set('client_secret',client.clientSecret);
  const response=await fetcher(spec.issuer+'/oauth/token',{method:'POST',headers:{accept:'application/json'},body,
    redirect:'manual',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(8_000)});
  try{
    if(response.status!==200)throw new ProviderError(response.status===429?'rate_limited':'upstream_error',undefined,response.status);
    if(response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')throw invalid();
    const bytes=await readBoundedBody(response,32*1024);
    if(!bytes)throw new ProviderError('response_too_large');
    const data=object(parseLosslessJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes),{rejectDuplicateKeys:true}));
    if('error' in data||'error_description' in data||!oauthToken(data.access_token)||
      typeof data.token_type!=='string'||data.token_type.toLowerCase()!=='bearer')throw invalid();
    const refresh=data.refresh_token??params.refresh_token;
    if(refresh!==undefined&&!oauthToken(refresh))throw invalid();
    if(data.scope!==undefined&&typeof data.scope!=='string')throw invalid();
    const granted=allowedScopes(data.scope??maximum.join(' '),maximum);
    const expiresIn=data.expires_in===undefined?undefined:Number(decimal(data.expires_in,true));
    if(expiresIn!==undefined&&(!Number.isSafeInteger(expiresIn)||expiresIn<1||expiresIn>366*86_400))throw invalid();
    return {transport,...client,accessToken:data.access_token,grantedScopes:granted.join(' '),
      ...(refresh===undefined?{}:{refreshToken:refresh}),...(expiresIn===undefined?{}:{expiresAt:String(Date.now()+expiresIn*1000)})};
  }finally { if(!response.body?.locked)await response.body?.cancel().catch(()=>{}); }
}

async function account(grant:Values,fetcher:typeof fetch){
  const manifest=findProvider(spec.id)!;
  const payload=await createProviderHttp(manifest,cloudConvertAdapter,{apiKey:grant.accessToken!},fetcher).get();
  cloudConvertAdapter.decode(object(payload),{manifest,resourceId:'account',asOf:new Date().toISOString()});
  return cloudConvertUserId(payload);
}

export async function finishCloudConvertOAuth(env:Env,session:unknown,callback:URL,fetcher:typeof fetch=fetch) {
  if(callback.searchParams.has('code')&&callback.searchParams.has('error'))throw invalid();
  const result=await consumeOAuthAttempt(spec,env,session,callback,false);
  if(!result){
    if(callback.searchParams.get('error')!=='access_denied')throw invalid();
    return null;
  }
  const grant=await exchange(checkedClient(result.clientId,result.clientSecret),result.params,fetcher,scopes);
  grant.account=await account(grant,fetcher);
  if(result.expectedAccount&&grant.account!==result.expectedAccount)throw new ReauthorizationRequired();
  return saveOAuthGrant(env,spec,result.attempt,grant);
}

export async function collectCloudConvertOAuth(env:Env,id:string,encrypted:string,values:Values,at:string,
  fetcher:typeof fetch=fetch,receivedAt?:()=>string){
  const manifest=findProvider(spec.id)!;
  if(values.transport!==transport||!oauthToken(values.accessToken)||!values.account||
    values.expiresAt!==undefined&&!/^\d{13}$/.test(values.expiresAt))throw new ReauthorizationRequired();
  const prior=allowedScopes(values.grantedScopes??'',scopes);
  const refresh=()=>{
    const refreshToken=values.refreshToken;
    if(!oauthToken(refreshToken))throw new ReauthorizationRequired();
    return rotateOAuthGrant(env,id,encrypted,async()=>{
      const client=checkedClient(values.clientId,values.clientSecret);
      const grant=await exchange(client,{grant_type:'refresh_token',refresh_token:refreshToken},fetcher,prior);
      if(await account(grant,fetcher)!==values.account)throw new ReauthorizationRequired();
      return {...grant,account:values.account!};
    },async()=>false);
  };
  const collect=(grant:Values)=>collectCloudConvertPage(manifest,{apiKey:grant.accessToken!},at,fetcher,receivedAt,{
    expectedUserId:grant.account!,taskAccess:allowedScopes(grant.grantedScopes??'',scopes).includes('task.read')
  });
  const expired=values.expiresAt!==undefined&&Number(values.expiresAt)<=Date.now()+15_000;
  if(!expired){
    try{return await collect(values);}
    catch(cause){
      if(!(cause instanceof ProviderError)||cause.code!=='unauthorized')throw cause;
      if(cause.httpStatus!==401)throw new ReauthorizationRequired(cause.sources);
    }
  }
  try{return await collect(await refresh());}
  catch(cause){
    if(cause instanceof ProviderError&&cause.code==='unauthorized')throw new ReauthorizationRequired(cause.sources);
    throw cause;
  }
}
