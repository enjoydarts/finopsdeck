import {decimal,object,parseLosslessJson,ProviderError} from '../../../../../packages/plugin-sdk/src/index.ts';
import {rateLimitError} from '../../../../../packages/plugin-sdk/src/http.ts';
import {pagerdutyOrigins} from '../../../../../packages/plugin-sdk/src/operations-report-reads.ts';
import {collectPagerdutyPage} from '../../../../../packages/providers/pagerduty/adapter.ts';
import {findProvider} from '../../../../../packages/providers/src/catalog.ts';
import {beginOAuthAttempt,consumeOAuthAttempt,oauthToken,OAuthTokenThrottled,ReauthorizationRequired,rotateOAuthGrant,saveOAuthGrant} from './outbound-oauth-store.ts';
import {readBoundedBody} from './request-body.ts';

const identityOrigin='https://identity.pagerduty.com';
const issuerPath='/global/oauth/anonymous';
const issuer='https://app.pagerduty.com'+issuerPath;
// Both exact issuer URIs appear in PagerDuty's official production discovery and developer documentation.
const issuers=new Set([issuer,identityOrigin+issuerPath]);
const spec={id:'pagerduty',issuer,name:'PagerDuty',responseIssuers:issuers} as const;
const jwksUrl=identityOrigin+issuerPath+'/jwks';
const scope='licenses.read';
const transport='pagerduty-oauth';
const invalid=()=>new ProviderError('invalid_response');
const encoder=new TextEncoder();
type Values=Record<string,string>;
type Client={clientId:string;clientSecret:string};

function client(clientId:unknown,clientSecret:unknown):Client {
  if(typeof clientId!=='string'||!/^[A-Za-z0-9._~-]{1,128}$/.test(clientId)||!oauthToken(clientSecret))throw invalid();
  return {clientId,clientSecret};
}
function siteFor(value:unknown){
  if(typeof value!=='string'||!(pagerdutyOrigins as readonly string[]).includes('https://'+value))throw invalid();
  return value;
}
function accountId(value:unknown):value is string{
  return typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
}
function scopes(value:unknown){
  if(typeof value!=='string')throw invalid();
  const items=value.trim().split(/\s+/);
  if(!items.includes(scope)||items.length!==new Set(items).size||items.some(item=>item!==scope&&item!=='openid'))throw invalid();
  return items.join(' ');
}
function positiveInteger(value:unknown){
  const n=Number(decimal(value,true));
  if(!Number.isSafeInteger(n)||n<1)throw invalid();
  return n;
}
function base64url(bytes:Uint8Array){
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
function decode(segment:string){
  if(!/^[A-Za-z0-9_-]+$/.test(segment)||segment.length%4===1)throw invalid();
  const bytes=Uint8Array.from(atob(segment.replaceAll('-','+').replaceAll('_','/')),part=>part.charCodeAt(0));
  if(base64url(bytes)!==segment)throw invalid();
  return bytes;
}
function json(bytes:Uint8Array){
  return object(parseLosslessJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes),{rejectDuplicateKeys:true}));
}

async function requestJson(url:string,fetcher:typeof fetch,body?:URLSearchParams){
  const response=await fetcher(url,{method:body?'POST':'GET',headers:{accept:'application/json'},body,
    redirect:'manual',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(8_000)});
  try {
    if(response.status===429){
      const limited=rateLimitError(response);
      if(body?.get('grant_type')==='refresh_token')throw new OAuthTokenThrottled(limited.retryAt);
      throw limited;
    }
    if(response.status!==200)throw new ProviderError('upstream_error',undefined,response.status);
    if(response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')throw invalid();
    const bytes=await readBoundedBody(response,64*1024);
    if(!bytes)throw new ProviderError('response_too_large');
    return json(bytes);
  }finally {
    if(!response.body?.locked)await response.body?.cancel().catch(()=>{});
  }
}

async function identify(token:unknown,accessToken:string,clientId:string,site:string,fetcher:typeof fetch){
  if(!oauthToken(token)||!/^[-\w]+\.[-\w]+\.[-\w]+$/.test(token))throw invalid();
  const [header64,payload64,signature64]=token.split('.') as [string,string,string];
  const header=json(decode(header64));
  if(header.alg!=='RS256'||!accountId(header.kid)||'crit' in header)throw invalid();
  const set=await requestJson(jwksUrl,fetcher);
  if(!Array.isArray(set.keys)||set.keys.length>32)throw invalid();
  const matching=set.keys.map(object).filter(key=>key.kid===header.kid);
  const key=matching[0];
  if(matching.length!==1||!key||key.kty!=='RSA'||key.alg!=='RS256'||key.use!=='sig'||
      typeof key.n!=='string'||typeof key.e!=='string'||key.n.length<342||key.n.length>1366||key.e.length>8||
      'd' in key)throw invalid();
  const publicKey=await crypto.subtle.importKey('jwk',{kty:'RSA',n:key.n,e:key.e,alg:'RS256',ext:true},
    {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
  const signature=decode(signature64);
  if((publicKey.algorithm as RsaKeyAlgorithm).modulusLength<2048||!await crypto.subtle.verify(publicKey.algorithm,publicKey,signature,
    encoder.encode(header64+'.'+payload64)))throw invalid();
  const claims=json(decode(payload64));
  const now=Math.floor(Date.now()/1000);
  const iat=positiveInteger(claims.iat),nbf=positiveInteger(claims.nbf),expiry=positiveInteger(claims.exp);
  const audience=claims.aud;
  if(typeof claims.iss!=='string'||!issuers.has(claims.iss)||claims.purpose!=='id'||claims.azp!==clientId||
    !Array.isArray(audience)||audience.length!==2||!audience.includes('https://'+site)||!audience.includes(clientId)||
    expiry<=now||iat>now+30||nbf>now+30||expiry<=Math.max(nbf,iat)||!accountId(claims.account_id))throw invalid();
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(accessToken)));
  if(claims.at_hash!==base64url(hash.slice(0,16)))throw invalid();
  return claims.account_id;
}

export async function beginPagerDutyOAuth(env:Env,session:unknown,origin:string,label:string,site:unknown,
  clientId:unknown,clientSecret:unknown,reconnectId?:string){
  const selected=reconnectId?undefined:siteFor(site);
  const params=await beginOAuthAttempt(spec,env,session,origin,label,reconnectId,async(_uri,previous)=>
    previous?client(previous.clientId,previous.clientSecret):client(clientId,clientSecret),selected);

  const url=new URL(identityOrigin+'/oauth/authorize');
  url.search=new URLSearchParams({...params,scope}).toString();
  return url.href;
}

async function exchange(credentials:Client,site:string,params:Values,fetcher:typeof fetch,account?:string):Promise<Values>{
  const response=await requestJson(identityOrigin+'/oauth/token',fetcher,new URLSearchParams({
    ...params,client_id:credentials.clientId,client_secret:credentials.clientSecret
  }));
  if('error' in response||'error_description' in response||!oauthToken(response.access_token)||
    !oauthToken(response.refresh_token)||response.refresh_token===params.refresh_token||
    typeof response.token_type!=='string'||response.token_type.toLowerCase()!=='bearer')throw invalid();
  const grantedScopes=scopes(response.scope);
  const expiresIn=positiveInteger(response.expires_in);
  if(expiresIn>366*86_400)throw invalid();
  // A refresh may omit ID Token. Keep the original account binding of the rotated, single-use grant.
  const verifiedAccount=account&&response.id_token===undefined?account:
    await identify(response.id_token,response.access_token,credentials.clientId,site,fetcher);
  if(account&&verifiedAccount!==account)throw new ReauthorizationRequired();
  return {transport,...credentials,site,account:verifiedAccount,grantedScopes,
    accessToken:response.access_token,refreshToken:response.refresh_token,expiresAt:String(Date.now()+expiresIn*1000)};
}
function licenses(grant:Values,at:string,fetcher:typeof fetch,receivedAt?:()=>string){
  return collectPagerdutyPage(findProvider(spec.id)!,{site:grant.site!,apiKey:grant.accessToken!},at,fetcher,undefined,receivedAt,'oauth');
}

export async function finishPagerDutyOAuth(env:Env,session:unknown,callback:URL,fetcher:typeof fetch=fetch){
  if(callback.searchParams.has('code')&&callback.searchParams.has('error'))throw invalid();
  const response=await consumeOAuthAttempt(spec,env,session,callback,false);
  if(!response){
    if(callback.searchParams.get('error')!=='access_denied')throw invalid();
    return null;
  }
  const grant=await exchange(client(response.clientId,response.clientSecret),siteFor(response.clientState??response.previousSite),response.params,fetcher);
  if(response.expectedAccount&&grant.account!==response.expectedAccount)throw new ReauthorizationRequired();
  await licenses(grant,new Date().toISOString(),fetcher);
  return saveOAuthGrant(env,spec,response.attempt,grant);
}

export async function collectPagerDutyOAuth(env:Env,id:string,encrypted:string,values:Values,at:string,
  fetcher:typeof fetch=fetch,receivedAt?:()=>string){
  if(values.transport!==transport||!oauthToken(values.accessToken)||!oauthToken(values.refreshToken)||
    !accountId(values.account)||!/^\d{13}$/.test(values.expiresAt??''))throw new ReauthorizationRequired();
  const site=siteFor(values.site);
  scopes(values.grantedScopes);
  if(Number(values.expiresAt)>Date.now()+15_000){
    try{return await licenses(values,at,fetcher,receivedAt);}
    catch(cause){
      if(!(cause instanceof ProviderError)||cause.code!=='unauthorized')throw cause;
      if(cause.httpStatus!==401)throw new ReauthorizationRequired(cause.sources);
    }
  }
  const grant=await rotateOAuthGrant(env,id,encrypted,async()=>exchange(client(values.clientId,values.clientSecret),site,
    {grant_type:'refresh_token',refresh_token:values.refreshToken!},fetcher,values.account),async()=>false);
  try{return await licenses(grant,at,fetcher,receivedAt);}
  catch(cause){
    if(cause instanceof ProviderError&&cause.code==='unauthorized')throw new ReauthorizationRequired(cause.sources);
    throw cause;
  }
}
