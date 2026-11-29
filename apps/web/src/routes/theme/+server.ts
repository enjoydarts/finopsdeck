import { error, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { readForm } from '$lib/server/forms';
import { appearanceReturnTo, isThemePreference, themeCookie } from '$lib/server/theme';

export const POST: RequestHandler = async ({ request, cookies, locals, url }) => {
  const form = await readForm(request, locals.locale);
  const theme = form.get('theme');
  if (!isThemePreference(theme)) error(400, t(locals.locale, 'error.invalidForm'));

  cookies.set(themeCookie, theme, {
    path: '/', httpOnly: true, secure: url.protocol === 'https:', sameSite: 'lax', maxAge: 31_536_000
  });
  redirect(303, appearanceReturnTo(form.get('returnTo')));
};
