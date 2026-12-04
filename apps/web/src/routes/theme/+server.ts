import { error, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { readForm } from '$lib/server/forms';
import { appearanceReturnTo, isThemePreference, themeCookie } from '$lib/server/theme';

export const POST: RequestHandler = async ({ request, cookies, locals, url }) => {
  const form = await readForm(request, locals.locale);
  const theme = form.get('theme');
  if (!isThemePreference(theme)) error(400, t(locals.locale, 'error.invalidForm'));

  if (locals.member) {
    const saved = await locals.env.DB.prepare("UPDATE workspace_members SET theme = ? WHERE id = ? AND status = 'active'")
      .bind(theme, locals.member.id).run();
    if (saved.meta.changes !== 1) error(403, t(locals.locale, 'error.forbidden'));
  } else {
    cookies.set(themeCookie, theme, {
      path: '/', httpOnly: true, secure: url.protocol === 'https:', sameSite: 'lax', maxAge: 31_536_000
    });
  }
  redirect(303, appearanceReturnTo(form.get('returnTo')));
};
