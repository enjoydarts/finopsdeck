import { beginFirecrawlOAuth, collectFirecrawlOAuth, firecrawlIssuer } from './firecrawl-oauth.ts';
import { beginScrapingBeeOAuth, collectScrapingBeeOAuth } from './scrapingbee-oauth.ts';
import { scrapingBeeIssuer } from './scrapingbee-mcp.ts';
import { collectBitlyOAuth } from './bitly-oauth.ts';
import { collectBirdOAuth } from './bird-oauth.ts';
import { beginDigitalOcean, collectDigitalOceanOAuth } from './digitalocean-oauth.ts';
import { issuer as digitalOceanIssuer } from './digitalocean-http.ts';
import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { collectGitHubApp, collectGitHubAppHistory } from './github-app.ts';
import { collectEmailOAuth, type EmailOAuthId } from './email-provider-oauth.ts';
import { collectCloudConvertOAuth } from './cloudconvert-oauth.ts';
import { collectPagerDutyOAuth } from './pagerduty-oauth.ts';
import { collectSumologicOAuth } from './sumologic-oauth.ts';
export { ReauthorizationRequired } from './digitalocean-oauth.ts';

interface OutboundProvider {
  transport: string;
  authorize?: { readonly origin: string; readonly start: typeof beginDigitalOcean };
  setupAction?: string;
  setupGuide?: string;
  setupFields?: readonly string[];
  configuredClient?: 'private-or-public' | 'confidential';
  reconnect?: false;
  setupDescriptionKey: 'connections.birdPermissions' | 'connections.oauthPermissions' | 'connections.githubRegisterExplanation' |
    'connections.brevoPermissions' | 'connections.resendPermissions' | 'connections.sumologicPermissions' | 'connections.cloudconvertPermissions' | 'connections.pagerdutyPermissions' | 'connections.bitlyPermissions' | 'connections.scrapingBeePermissions' | 'connections.firecrawlPermissions';
  failureKey: 'connections.birdFailed' | 'connections.oauthFailed' | 'connections.githubRegisterFailed' | 'connections.emailOAuthFailed' | 'connections.bitlyAuthorizationFailed' | 'connections.scrapingBeeAuthorizationFailed' | 'connections.firecrawlAuthorizationFailed';
  canceledKey: 'connections.birdCanceled' | 'connections.oauthCanceled' | 'connections.githubRegisterCanceled' | 'connections.emailOAuthCanceled';
  collect(...args: [...Parameters<typeof collectDigitalOceanOAuth>,cursor?:string]): Promise<CollectionPage>;
  collectHistory?: typeof collectGitHubAppHistory;
  collectAuthenticatedHistory?(env:Env,id:string,encrypted:string,values:Record<string,string>,date:string,at:string,
    fetcher?:typeof fetch,receivedAt?:()=>string,cursor?:string): Promise<CollectionPage>;
}

function emailOAuth(id:EmailOAuthId):OutboundProvider {
  return {
    transport:id+'-oauth',setupAction:'/oauth/connect/'+id,
    setupGuide:id==='brevo'?'https://developers.brevo.com/docs/oauth-integration-guide':'https://resend.com/docs/guides/building-a-resend-oauth-client',
    configuredClient:id==='brevo'?'private-or-public':'confidential',
    ...(id==='resend'?{reconnect:false}:{}),
    setupDescriptionKey:id==='brevo'?'connections.brevoPermissions':'connections.resendPermissions',
    failureKey:'connections.emailOAuthFailed',canceledKey:'connections.emailOAuthCanceled',
    collect:(env,connectionId,encrypted,values,at,fetcher,receivedAt)=>
      collectEmailOAuth(id,env,connectionId,encrypted,values,at,fetcher,receivedAt),
    collectAuthenticatedHistory:(env,connectionId,encrypted,values,date,at,fetcher,receivedAt)=>
      collectEmailOAuth(id,env,connectionId,encrypted,values,at,fetcher,receivedAt,date)
  };
}

export const outboundProviders = new Map<string, OutboundProvider>([
  ['bitly',{
    transport:'bitly-oauth',setupAction:'/oauth/connect/bitly',configuredClient:'confidential',
    setupGuide:'https://dev.bitly.com/docs/getting-started/authentication/#oauth-web-flow',
    setupDescriptionKey:'connections.bitlyPermissions',failureKey:'connections.bitlyAuthorizationFailed',
    canceledKey:'connections.emailOAuthCanceled',
    collect:(_env,_id,_encrypted,values,at,fetcher,receivedAt,cursor)=>collectBitlyOAuth(values,at,fetcher,receivedAt,undefined,cursor),
    collectAuthenticatedHistory:(_env,_id,_encrypted,values,date,at,fetcher,receivedAt,cursor)=>
      collectBitlyOAuth(values,at,fetcher,receivedAt,date,cursor)
  }],
  ['firecrawl', {
    transport: 'firecrawl-oauth', authorize: { origin: firecrawlIssuer, start: beginFirecrawlOAuth },
    setupAction: '/connections/new/firecrawl?/oauth', setupGuide: 'https://docs.firecrawl.dev/oauth', setupDescriptionKey: 'connections.firecrawlPermissions',
    failureKey: 'connections.firecrawlAuthorizationFailed', canceledKey: 'connections.emailOAuthCanceled',
    collect: (env,id,encrypted,values,at,fetcher,receivedAt,cursor) =>
      collectFirecrawlOAuth(env,id,encrypted,values,at,fetcher,receivedAt,undefined,cursor),
    collectAuthenticatedHistory: (env,id,encrypted,values,date,at,fetcher,receivedAt,cursor) =>
      collectFirecrawlOAuth(env,id,encrypted,values,at,fetcher,receivedAt,date,cursor)
  }],
  ['scrapingbee', {
    transport: 'scrapingbee-mcp', reconnect: false,
    authorize: { origin: scrapingBeeIssuer, start: beginScrapingBeeOAuth },
    setupGuide: 'https://www.scrapingbee.com/documentation/remote-mcp/',
    setupDescriptionKey: 'connections.scrapingBeePermissions',
    failureKey: 'connections.scrapingBeeAuthorizationFailed', canceledKey: 'connections.emailOAuthCanceled',
    collect: collectScrapingBeeOAuth
  }],
  ['brevo',emailOAuth('brevo')],
  ['resend',emailOAuth('resend')],
  ['cloudconvert',{
    transport:'cloudconvert-oauth',setupAction:'/oauth/connect/cloudconvert',configuredClient:'confidential',
    setupGuide:'https://cloudconvert.com/dashboard/api/v2/clients',
    setupDescriptionKey:'connections.cloudconvertPermissions',failureKey:'connections.emailOAuthFailed',
    canceledKey:'connections.emailOAuthCanceled',collect:collectCloudConvertOAuth
  }],
  ['pagerduty',{
    transport:'pagerduty-oauth',setupAction:'/oauth/connect/pagerduty',setupFields:['site'],configuredClient:'confidential',
    setupGuide:'https://docs.pagerduty.com/developer/oauth-functionality',
    setupDescriptionKey:'connections.pagerdutyPermissions',failureKey:'connections.emailOAuthFailed',
    canceledKey:'connections.emailOAuthCanceled',collect:collectPagerDutyOAuth
  }],
  ['sumologic',{
    transport:'sumologic-oauth',setupAction:'/oauth/connect/sumologic',setupFields:['site'],configuredClient:'confidential',reconnect:false,
    setupGuide:'https://www.sumologic.com/help/docs/manage/security/oauth/#authorization-code-flow',
    setupDescriptionKey:'connections.sumologicPermissions',failureKey:'connections.emailOAuthFailed',canceledKey:'connections.emailOAuthCanceled',
    collect:collectSumologicOAuth
  }],
  ['digitalocean', {
    transport: 'digitalocean-mcp',
    authorize: { origin: digitalOceanIssuer, start: beginDigitalOcean },
    collect: async (env,connectionId,encrypted,values,at,fetcher,receivedAt) =>
      ({observations:await collectDigitalOceanOAuth(env,connectionId,encrypted,values,at,fetcher,receivedAt)}),
    setupDescriptionKey: 'connections.oauthPermissions',
    failureKey: 'connections.oauthFailed', canceledKey: 'connections.oauthCanceled'
  }],
  ['bird', {
    transport: 'bird-oauth',
    setupAction: '/oauth/connect/bird', collect: collectBirdOAuth,
    setupDescriptionKey: 'connections.birdPermissions', failureKey: 'connections.birdFailed',
    canceledKey: 'connections.birdCanceled'
  }],
  ['github', {
    transport: 'github-app', setupAction: '/oauth/connect/github', collect: collectGitHubApp,
    collectHistory: collectGitHubAppHistory,
    setupFields: ['organization'], setupDescriptionKey: 'connections.githubRegisterExplanation',
    failureKey: 'connections.githubRegisterFailed', canceledKey: 'connections.githubRegisterCanceled'
  }]
]);
