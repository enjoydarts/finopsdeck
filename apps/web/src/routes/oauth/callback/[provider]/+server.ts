import { finishFirecrawlOAuth } from '$lib/server/firecrawl-oauth';
import { finishScrapingBeeOAuth } from '$lib/server/scrapingbee-oauth';
import { error, redirect } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { finishEmailOAuth, isEmailOAuthId } from '$lib/server/email-provider-oauth';
import { finishCloudConvertOAuth } from '$lib/server/cloudconvert-oauth';
import { finishBitlyOAuth } from '$lib/server/bitly-oauth';
import { finishPagerDutyOAuth } from '$lib/server/pagerduty-oauth';
import { finishSumologicOAuth } from '$lib/server/sumologic-oauth';
import { enqueueConnection } from '$lib/server/collector';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, cookies, params, url }) => {
  const {provider}=params;
  if(provider!=='firecrawl'&&provider!=='scrapingbee'&&provider!=='bitly'&&provider!=='pagerduty'&&provider!=='sumologic'&&provider!=='cloudconvert'&&!isEmailOAuthId(provider)) error(404,t(locals.locale,'error.providerUnavailable'));
  let id: string | null | undefined;
  let previousGrantRevocationFailed = false;
  try {
    if (provider==='firecrawl') {
      const result = await finishFirecrawlOAuth(locals.env,cookies.get(sessionCookie),url);
      id = result?.id;
      previousGrantRevocationFailed = result?.previousGrantRevocationFailed === true;
    } else id=provider==='scrapingbee'?await finishScrapingBeeOAuth(locals.env,cookies.get(sessionCookie),url):
      provider==='sumologic'?await finishSumologicOAuth(locals.env,cookies.get(sessionCookie),url):
      provider==='bitly'?await finishBitlyOAuth(locals.env,cookies.get(sessionCookie),url):
      provider==='pagerduty'?await finishPagerDutyOAuth(locals.env,cookies.get(sessionCookie),url):
      provider==='cloudconvert'?await finishCloudConvertOAuth(locals.env,cookies.get(sessionCookie),url):
        await finishEmailOAuth(provider,locals.env,cookies.get(sessionCookie),url);
  } catch {
    redirect(303,'/connections/new/'+provider+'?oauth=failed');
  }
  if(!id) redirect(303,'/connections/new/'+provider+'?oauth=canceled');
  await enqueueConnection(locals.env,id);
  if (previousGrantRevocationFailed) redirect(303,'/connections/new/firecrawl?oauth=previous-grant-active');
  redirect(303,'/connections/'+encodeURIComponent(id));
};
