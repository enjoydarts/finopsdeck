import { readForm } from '$lib/server/forms';
import { hasPasskey } from '$lib/server/passkeys';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { canAttemptLogin, findAdmin, startSession } from '$lib/server/auth';
import { sameToken } from '../../../../../../packages/core/src/security.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (locals.authenticated) redirect(303, '/');
  if (!locals.setupComplete) redirect(303, '/setup');
  return { passkeyAvailable: await hasPasskey(locals.env.DB, url.origin) };
};

export const actions: Actions = {
  default: async ({ request, locals, cookies, url, getClientAddress }) => {
    const db = locals.env.DB;
    if (!locals.setupComplete) redirect(303, '/setup');
    if (!await canAttemptLogin(db, getClientAddress())) return fail(429, { error: 'error.rateLimited' as const });
    const form = await readForm(request, locals.locale);
    const admin = await findAdmin(db);
    if (!admin || !await sameToken(form.get('password'), admin.accessHash)) {
      return fail(400, { error: 'error.incorrectPassword' as const });
    }
    if (!await startSession(db,cookies,url.protocol==='https:')) return fail(403,{error:'error.unauthorized' as const});
    redirect(303, '/');
  }
};
