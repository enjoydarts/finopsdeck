import { redirect } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { beginBird } from '$lib/server/bird-oauth';
import { readForm } from '$lib/server/forms';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, cookies, url }) => {
  const form = await readForm(request, locals.locale);
  const label = form.get('label');
  const id = form.get('connectionId');
  const failed = '/connections/new/bird?oauth=failed';
  if (typeof label !== 'string' || (id !== null && (typeof id !== 'string' || !id || id.length > 80))) redirect(303, failed);
  let authorization: string;
  try {
    authorization = await beginBird(locals.env, cookies.get(sessionCookie), url.origin, label, id ?? undefined);
  } catch {
    redirect(303, failed);
  }
  // Complete the same-origin POST before navigating to the external consent screen.
  // A cross-origin redirect on the form itself is blocked by form-action 'self'.
  const href = authorization.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const link = t(locals.locale, 'connections.authorizeProvider', {provider: 'Bird'}).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  return new Response(`<!doctype html><html lang="${locals.locale}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="refresh" content="0;url=${href}"><title>${link}</title>
    <main><a href="${href}" rel="noreferrer">${link}</a></main></html>`, {
    headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store',
      'content-security-policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"}
  });
};
