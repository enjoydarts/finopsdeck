import { readForm } from '$lib/server/forms';
import { hasPasskey } from '$lib/server/passkeys';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { canAttemptLogin, readInstallationAccessKey, startAccessKeySession } from '$lib/server/auth';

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
    const authority = await readInstallationAccessKey(db,form.get('password'));
    if (!authority) {
      return fail(400, { error: 'error.incorrectPassword' as const });
    }
    if (!await startAccessKeySession(db,cookies,url.protocol==='https:',authority)) return fail(403,{error:'error.unauthorized' as const});
    redirect(303, '/');
  }
};
