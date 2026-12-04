import { readForm } from '$lib/server/forms';
import { error, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isLocale, t } from '$lib/i18n';
import { persistLocale } from '$lib/server/auth';

export const POST: RequestHandler = async ({ request, locals, cookies, url }) => {
  const form = await readForm(request, locals.locale);
  const next = form.get('locale');
  if (!isLocale(next)) error(400, t(locals.locale, 'error.invalidForm'));
  persistLocale(cookies, next, url.protocol === 'https:');
  if (!locals.setupComplete) redirect(303, '/setup');
  const returnTo = form.get('returnTo');
  redirect(303, returnTo === '/join' || returnTo === '/recover' ? returnTo : '/login');
};
