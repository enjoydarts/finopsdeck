import {digestToken,isToken} from '../../../../../packages/core/src/security.ts';
import {createProviderHttp,decimal,object,parseLosslessJson,ProviderError} from '../../../../../packages/plugin-sdk/src/index.ts';
import {sumologicOrigins} from '../../../../../packages/plugin-sdk/src/saas-report-reads.ts';
import {collectSumologicPage,sumologicStatusAdapter} from '../../../../../packages/providers/sumologic/adapter.ts';
import {findProvider} from '../../../../../packages/providers/src/catalog.ts';
import {beginOAuthAttempt,consumeOAuthAttempt,oauthToken,ReauthorizationRequired,rotateOAuthGrant,saveOAuthGrant} from './outbound-oauth-store.ts';
import {readBoundedBody} from './request-body.ts';

const scopes=['viewAccountOverview','viewScheduledViews','viewPartitions','viewFields','viewFieldExtractionRules','viewMonitorsV2',
  'viewSlos','viewOrganizations','viewUsageManagement'] as const;
const specs=sumologicOrigins.map(origin=>{
  const site=new URL(origin).hostname;
  return {id:'sumologic' as const,name:'Sumo Logic',issuer:'https://service.'+site.slice('api.'.length),site};
});
type Spec=typeof specs[number];
type Values=Record<string,string>;
type Client={clientId:string;clientSecret:string};
const invalid=()=>new ProviderError('invalid_response');

function siteSpec(site:unknown):Spec {
  const spec=specs.find(candidate=>candidate.site===site);
  if(!spec)throw new ProviderError('invalid_credentials');
  return spec;
}

function checkedClient(clientId:unknown,clientSecret:unknown):Client {
  if(typeof clientId!=='string'||!/^[A-Za-z0-9._~-]{8,128}$/.test(clientId)||!oauthToken(clientSecret))throw invalid();
  return {clientId,clientSecret};
}

async function requestJson(url:string,fetcher:typeof fetch,init:RequestInit={}) {
  const response=await fetcher(url,{...init,redirect:'manual',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(8000)});
  try {
    if(response.status!==200)throw new ProviderError(response.status===429?'rate_limited':
      response.status===401||response.status===403?'unauthorized':'upstream_error',undefined,response.status);
    if(response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')throw invalid();
    const bytes=await readBoundedBody(response,32*1024);
    if(!bytes)throw new ProviderError('response_too_large');
    return object(parseLosslessJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes),{rejectDuplicateKeys:true}));
  } finally {
    if(!response.body?.locked)await response.body?.cancel().catch(()=>{});
  }
}

async function approvedAuthorization(spec:Spec,fetcher:typeof fetch) {
  const resource='https://'+spec.site;
  const [metadata,protectedApi]=await Promise.all([
    requestJson(spec.issuer+'/.well-known/oauth-authorization-server',fetcher),
    requestJson(resource+'/.well-known/oauth-protected-resource',fetcher)
  ]);
  const url=spec.issuer+'/oauth2/authorize';
  if(metadata.issuer!==spec.issuer||metadata.authorization_endpoint!==url||metadata.token_endpoint!==spec.issuer+'/oauth2/token'||
    (metadata.response_types_supported!==undefined&&(!Array.isArray(metadata.response_types_supported)||!metadata.response_types_supported.includes('code')))||
    (metadata.grant_types_supported!==undefined&&(!Array.isArray(metadata.grant_types_supported)||
      !metadata.grant_types_supported.includes('authorization_code')||!metadata.grant_types_supported.includes('refresh_token')))||
    !Array.isArray(metadata.code_challenge_methods_supported)||!metadata.code_challenge_methods_supported.includes('S256')||
    !Array.isArray(metadata.token_endpoint_auth_methods_supported)||!metadata.token_endpoint_auth_methods_supported.includes('client_secret_basic')||
    protectedApi.resource!==resource||!Array.isArray(protectedApi.authorization_servers)||
    !protectedApi.authorization_servers.includes(spec.issuer)||!Array.isArray(protectedApi.scopes_supported))throw invalid();
  const advertised=protectedApi.scopes_supported;
  const supported=scopes.filter(scope=>advertised.includes(scope));
  if(!supported.includes('viewAccountOverview'))throw invalid();
  return {url,scopes:supported};
}

export async function beginSumologicOAuth(env:Env,session:unknown,origin:string,label:string,site:unknown,clientId:unknown,
  clientSecret:unknown,fetcher:typeof fetch=fetch) {
  if(!isToken(session))throw invalid();
  const spec=siteSpec(site),client=checkedClient(clientId,clientSecret);
  const authorize=await approvedAuthorization(spec,fetcher);
  const requested=authorize.scopes.join(' ');
  const params=await beginOAuthAttempt(spec,env,session,origin,label,undefined,async()=>client,requested);
  const target=new URL(authorize.url);
  target.search=new URLSearchParams({...params,scope:requested}).toString();
  return target.href;
}

function checkedScopes(value:unknown,allowed:readonly string[]) {
  if(typeof value!=='string')throw invalid();
  const names=value.trim().split(/\s+/);
  if(!names.includes('viewAccountOverview')||names.length!==new Set(names).size||names.some(name=>!allowed.includes(name)))throw invalid();
  return names;
}

async function exchange(spec:Spec,client:Client,params:Values,fetcher:typeof fetch,validScopes:string[]):Promise<Values> {
  const data=await requestJson(spec.issuer+'/oauth2/token',fetcher,{method:'POST',body:new URLSearchParams(params),headers:{
    accept:'application/json',authorization:'Basic '+btoa(encodeURIComponent(client.clientId)+':'+encodeURIComponent(client.clientSecret))
  }});
  const refresh=data.refresh_token??params.refresh_token;
  const seconds=Number(decimal(data.expires_in,true));
  if(Object.hasOwn(data,'error')||Object.hasOwn(data,'error_description')||!oauthToken(data.access_token)||!oauthToken(refresh)||
    typeof data.token_type!=='string'||data.token_type.toLowerCase()!=='bearer'||
    !Number.isSafeInteger(seconds)||seconds<1||seconds>300)throw invalid();
  const granted=data.scope===undefined?validScopes:checkedScopes(data.scope,validScopes);
  return {transport:'sumologic-oauth',site:spec.site,...client,accessToken:data.access_token,refreshToken:refresh,
    expiresAt:String(Date.now()+seconds*1000),grantedScopes:granted.join(' ')};
}

export async function finishSumologicOAuth(env:Env,session:unknown,callback:URL,fetcher:typeof fetch=fetch) {
  const state=callback.searchParams.get('state');
  if(!isToken(session)||!isToken(state)||callback.searchParams.has('code')&&callback.searchParams.has('error'))throw invalid();
  const issuer=await env.DB.prepare(`SELECT issuer FROM outbound_oauth_attempts
    WHERE state_hash=? AND session_hash=? AND redirect_uri=? AND expires_at>?`)
    .bind(await digestToken(state),await digestToken(session),callback.origin+callback.pathname,Date.now()).first<string>('issuer');
  const spec=specs.find(candidate=>candidate.issuer===issuer);
  if(!spec)throw invalid();
  const result=await consumeOAuthAttempt(spec,env,session,callback,false);
  if(!result){
    if(callback.searchParams.get('error')!=='access_denied')throw invalid();
    return null;
  }
  const grant=await exchange(spec,checkedClient(result.clientId,result.clientSecret),result.params,fetcher,checkedScopes(result.clientState,scopes));
  const manifest=findProvider(spec.id)!;
  const payload=await createProviderHttp(manifest,{...sumologicStatusAdapter,auth:'sumo-oauth'},
    {site:spec.site,oauthAccessToken:grant.accessToken!},fetcher).get();
  sumologicStatusAdapter.decode(object(payload),{manifest,resourceId:'account',asOf:new Date().toISOString()});
  return saveOAuthGrant(env,spec,result.attempt,grant);
}

export async function collectSumologicOAuth(env:Env,id:string,encrypted:string,values:Values,at:string,
  fetcher:typeof fetch=fetch,receivedAt?:()=>string) {
  const spec=siteSpec(values.site),manifest=findProvider(spec.id)!;
  if(!oauthToken(values.refreshToken)||!oauthToken(values.accessToken)||!/^\d{13}$/.test(values.expiresAt??''))throw new ReauthorizationRequired();
  const refreshed=Number(values.expiresAt)<=Date.now()+30_000;
  const granted=checkedScopes(values.grantedScopes,scopes);
  const refresh=()=>rotateOAuthGrant(env,id,encrypted,()=>exchange(spec,checkedClient(values.clientId,values.clientSecret),
    {grant_type:'refresh_token',refresh_token:values.refreshToken!},fetcher,granted),async()=>false);
  const collect=(grant:Values)=>collectSumologicPage(manifest,{site:spec.site},at,fetcher,undefined,receivedAt,grant.accessToken);
  const retryUnauthorized=async(grant:Values)=>{
    try { return await collect(grant); }
    catch(cause) {
      if(cause instanceof ProviderError&&cause.httpStatus===401)throw new ReauthorizationRequired(cause.sources);
      throw cause;
    }
  };
  if(refreshed)return retryUnauthorized(await refresh());
  try { return await collect(values); }
  catch(cause) {
    if(!(cause instanceof ProviderError)||cause.httpStatus!==401)throw cause;
    return retryUnauthorized(await refresh());
  }
}
