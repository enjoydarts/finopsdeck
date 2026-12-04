import { readForm } from '$lib/server/forms';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { bootstrapMemberId, persistLocale, startAccessKeySession } from '$lib/server/auth';
import { digestToken, isToken, sameToken } from '../../../../../../packages/core/src/security.ts';
import { validatePreferences } from '../../../../../../packages/core/src/preferences.ts';

export const load: PageServerLoad = ({ locals }) => {
  if (locals.setupComplete) redirect(303, locals.authenticated ? '/' : '/login');
  return { setupAvailable: isToken(locals.env.SETUP_TOKEN) && isToken(locals.env.DATA_ENCRYPTION_KEY_V1) };
};

export const actions: Actions = {
  default: async ({ request, url, locals, cookies }) => {
    const { DB, SETUP_TOKEN, DATA_ENCRYPTION_KEY_V1 } = locals.env;
    if (locals.setupComplete) return fail(409, { error: 'error.setupComplete' as const });
    if (!isToken(SETUP_TOKEN) || !isToken(DATA_ENCRYPTION_KEY_V1)) return fail(503, { error: 'error.setupUnavailable' as const });
    const form = await readForm(request, locals.locale);
    if (!await sameToken(form.get('setupToken'), await digestToken(SETUP_TOKEN))) {
      return fail(403, { error: 'error.invalidSetupToken' as const });
    }
    const password = form.get('password');
    if (!isToken(password) || await sameToken(password, await digestToken(SETUP_TOKEN))) {
      return fail(400, { error: 'error.invalidPassword' as const });
    }
    const prefs = validatePreferences(form.get('locale') ?? locals.locale, form.get('timeZone'), form.get('displayCurrency'));
    if (!prefs || !prefs.locale) return fail(400, { error: 'error.invalidForm' as const });
    const accessHash = await digestToken(password);
    const result = await DB.prepare(`
      INSERT INTO admin (id, access_hash, canonical_origin, locale, time_zone, display_currency, created_at)
      VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
    `).bind(accessHash, url.origin, prefs.locale, prefs.timeZone, prefs.displayCurrency, new Date().toISOString()).run();
    if (!result.meta.changes) return fail(409, { error: 'error.setupComplete' as const });
    if (!await startAccessKeySession(DB,cookies,url.protocol==='https:',{ownerId:bootstrapMemberId,accessHash,generation:0})) {
      return fail(503,{error:'error.setupUnavailable' as const});
    }
    persistLocale(cookies, prefs.locale, url.protocol === 'https:');
    redirect(303, '/');
  }
};
