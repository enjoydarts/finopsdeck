import { error, redirect } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { beginEmailOAuth, isEmailOAuthId } from '$lib/server/email-provider-oauth';
import { beginCloudConvertOAuth } from '$lib/server/cloudconvert-oauth';
import { beginBitlyOAuth } from '$lib/server/bitly-oauth';
import { beginPagerDutyOAuth } from '$lib/server/pagerduty-oauth';
import { beginSumologicOAuth } from '$lib/server/sumologic-oauth';
import { readForm } from '$lib/server/forms';
import { providerText } from '$lib/providers';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, params, locals, cookies, url }) => {
  const { provider } = params;
  if (provider!=='bitly'&&provider!=='pagerduty'&&provider!=='sumologic'&&provider!=='cloudconvert'&&!isEmailOAuthId(provider)) error(404,t(locals.locale,'error.providerUnavailable'));
  const form = await readForm(request,locals.locale);
  const label = form.get('label');
  const id = form.get('connectionId');
  const failed = '/connections/new/'+provider+'?oauth=failed';
  if (typeof label !== 'string' || id !== null && (typeof id!=='string'||!id||id.length>80)) redirect(303,failed);
  let authorization: string;
  try {
    if(provider==='sumologic'){
      if(id!==null)redirect(303,failed);
      authorization=await beginSumologicOAuth(locals.env,cookies.get(sessionCookie),url.origin,label,form.get('site'),
        form.get('oauthClientId'),form.get('oauthClientSecret'));
    }else if(provider==='bitly'){
      authorization=await beginBitlyOAuth(locals.env,cookies.get(sessionCookie),url.origin,label,
        form.get('oauthClientId'),form.get('oauthClientSecret'),id??undefined);
    }else if(provider==='pagerduty'){
      authorization=await beginPagerDutyOAuth(locals.env,cookies.get(sessionCookie),url.origin,label,form.get('site'),
        form.get('oauthClientId'),form.get('oauthClientSecret'),id??undefined);
    }else if(provider==='cloudconvert'){
      authorization=await beginCloudConvertOAuth(locals.env,cookies.get(sessionCookie),url.origin,label,
        form.get('oauthClientId'),form.get('oauthClientSecret'),id??undefined);
    }else authorization=await beginEmailOAuth(provider,locals.env,cookies.get(sessionCookie),url.origin,label,
      form.get('oauthClientId'),form.get('oauthClientSecret'),id??undefined);
  } catch {
    redirect(303,failed);
  }
  const href = authorization.replaceAll('&','&amp;').replaceAll('"','&quot;');
  const link = t(locals.locale,'connections.authorizeProvider',{provider:providerText(locals.locale,provider,'name')})
    .replaceAll('&','&amp;').replaceAll('<','&lt;');
  // Navigate after the same-origin form submission has completed.
  return new Response(`<!doctype html><html lang="${locals.locale}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="refresh" content="0;url=${href}"><title>${link}</title>
    <main><a href="${href}" rel="noreferrer">${link}</a></main></html>`,{
    headers:{'content-type':'text/html; charset=utf-8','cache-control':'private, no-store','referrer-policy':'no-referrer',
      'content-security-policy':"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"}
  });
};
