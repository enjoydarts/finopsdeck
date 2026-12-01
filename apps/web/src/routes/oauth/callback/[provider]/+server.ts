import { error, redirect } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { finishEmailOAuth, isEmailOAuthId } from '$lib/server/email-provider-oauth';
import { enqueueConnection } from '$lib/server/collector';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, cookies, params, url }) => {
  const {provider}=params;
  if(!isEmailOAuthId(provider)) error(404,t(locals.locale,'error.providerUnavailable'));
  let id;
  try {
    id=await finishEmailOAuth(provider,locals.env,cookies.get(sessionCookie),url);
  } catch {
    redirect(303,'/connections/new/'+provider+'?oauth=failed');
  }
  if(!id) redirect(303,'/connections/new/'+provider+'?oauth=canceled');
  await enqueueConnection(locals.env,id);
  redirect(303,'/connections/'+encodeURIComponent(id));
};
