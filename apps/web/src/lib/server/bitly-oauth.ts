import {digestToken,isToken} from '../../../../../packages/core/src/security.ts';
import {object,parseLosslessJson,ProviderError,type CollectionPage} from '../../../../../packages/plugin-sdk/src/index.ts';
import {collectBitlyPage,readBitlyLogin} from '../../../../../packages/providers/bitly/adapter.ts';
import {findProvider} from '../../../../../packages/providers/src/catalog.ts';
import {beginOAuthAttempt,consumeOAuthAttempt,oauthToken,ReauthorizationRequired,saveOAuthGrant} from './outbound-oauth-store.ts';
import {readBoundedBody} from './request-body.ts';

const spec={id:'bitly',issuer:'https://bitly.com',name:'Bitly'} as const;
const tokenEndpoint='https://api-ssl.bitly.com/oauth/access_token';
const transport='bitly-oauth';
const invalid=()=>new ProviderError('invalid_response');
type Values=Record<string,string>;

function client(clientId:unknown,clientSecret:unknown){
  if(typeof clientId!=='string'||!/^[A-Za-z0-9._~-]{1,128}$/.test(clientId)||!oauthToken(clientSecret))throw invalid();
  return {clientId,clientSecret};
}

export async function beginBitlyOAuth(env:Env,session:unknown,origin:string,label:string,clientId:unknown,
  clientSecret:unknown,reconnectId?:string){
  const {client_id,redirect_uri,state}=await beginOAuthAttempt(spec,env,session,origin,label,reconnectId,async(_uri,previous)=>
    previous?client(previous.clientId,previous.clientSecret):client(clientId,clientSecret));
  const authorization=new URL(spec.issuer+'/oauth/authorize');
  authorization.search=new URLSearchParams({client_id,redirect_uri,state}).toString();
  return authorization.href;
}

async function exchange(result:NonNullable<Awaited<ReturnType<typeof consumeOAuthAttempt>>>,fetcher:typeof fetch){
  const credentials=client(result.clientId,result.clientSecret);
  const {code,redirect_uri,grant_type}=result.params;
  const response=await fetcher(tokenEndpoint,{method:'POST',headers:{accept:'application/json'},
    body:new URLSearchParams({client_id:credentials.clientId,client_secret:credentials.clientSecret,code:code!,
      redirect_uri:redirect_uri!,grant_type:grant_type!}),signal:AbortSignal.timeout(8_000),
    redirect:'manual',credentials:'omit',cache:'no-store'});
  try{
    if(response.status!==200)throw new ProviderError(response.status===429?'rate_limited':'upstream_error',undefined,response.status);
    if(response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json')throw invalid();
    const data=await readBoundedBody(response,32*1024);
    if(!data)throw new ProviderError('response_too_large');
    const grant=object(parseLosslessJson(new TextDecoder('utf-8',{fatal:true}).decode(data),{rejectDuplicateKeys:true}));
    if(!oauthToken(grant.access_token)||typeof grant.login!=='string'||'error' in grant||'error_description' in grant)throw invalid();
    const login=await readBitlyLogin(findProvider(spec.id)!,{apiKey:grant.access_token},fetcher);
    if(login!==grant.login)throw invalid();
    const account=await digestToken('bitly-user:'+login);
    if(result.expectedAccount&&result.expectedAccount!==account)throw new ReauthorizationRequired();
    return {transport,...credentials,accessToken:grant.access_token,account};
  }finally{
    if(!response.body?.locked)await response.body?.cancel().catch(()=>{});
  }
}

export async function finishBitlyOAuth(env:Env,session:unknown,callback:URL,fetcher:typeof fetch=fetch){
  if(callback.searchParams.has('code')&&callback.searchParams.has('error'))throw invalid();
  const result=await consumeOAuthAttempt(spec,env,session,callback,false);
  if(!result){
    if(callback.searchParams.get('error')!=='access_denied')throw invalid();
    return null;
  }
  return saveOAuthGrant(env,spec,result.attempt,await exchange(result,fetcher));
}

export async function collectBitlyOAuth(values:Values,asOf:string,fetcher?:typeof fetch,receivedAt?:()=>string,
  date?:string,cursor?:string):Promise<CollectionPage>{
  if(values.transport!==transport||!oauthToken(values.accessToken)||!isToken(values.account))throw new ReauthorizationRequired();
  try{
    return await collectBitlyPage(findProvider(spec.id)!,{apiKey:values.accessToken},asOf,fetcher,date,receivedAt,cursor);
  }catch(cause){
    if(cause instanceof ProviderError&&cause.code==='unauthorized'&&cause.httpStatus===401)throw new ReauthorizationRequired(cause.sources);
    throw cause;
  }
}
