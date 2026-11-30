import { redirect } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { readForm } from '$lib/server/forms';
import { beginGitHub } from '$lib/server/github-app';
import type { RequestHandler } from './$types';

function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export const POST: RequestHandler = async ({ request, locals, cookies, url }) => {
  const form = await readForm(request, locals.locale);
  const label = form.get('label') ?? '';
  const id = form.get('connectionId');
  const organization = form.get('organization');
  const failed = '/connections/new/github?oauth=failed';
  if (typeof label !== 'string' || (id !== null && (typeof id !== 'string' || id.length > 80)) ||
      (organization !== null && (typeof organization !== 'string' || organization.length > 80))) redirect(303, failed);
  let registration;
  try {
    registration = await beginGitHub(locals.env, cookies.get(sessionCookie), url.origin, label,
      organization?.trim() || undefined, id || undefined);
  } catch {
    redirect(303, failed);
  }
  const { locale } = locals;
  const title = escapeHtml(t(locale, 'connections.githubRegisterTitle'));
  const explanation = escapeHtml(t(locale, 'connections.githubRegisterExplanation'));
  const next = escapeHtml(t(locale, 'connections.githubRegisterContinue'));
  return new Response(`<!doctype html><html lang="${escapeHtml(locale)}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
    <main><h1>${title}</h1><p>${explanation}</p>
    <form method="post" action="${escapeHtml(registration.action)}">
      <input type="hidden" name="manifest" value="${escapeHtml(registration.manifest)}">
      <button type="submit">${next}</button>
    </form></main></html>`, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; form-action https://github.com; frame-ancestors 'none'; base-uri 'none'",
      'cache-control': 'private, no-store'
    }
  });
};
