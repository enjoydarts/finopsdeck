import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { getCollectionDiagnostics, saveDailyQueueLimit } from '$lib/server/collection-operations';
import { readForm } from '$lib/server/forms';

export const load: PageServerLoad = async ({ locals }) => ({ diagnostics: await getCollectionDiagnostics(locals.env.DB) });

export const actions: Actions = {
  save: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const result = await saveDailyQueueLimit(locals.env.DB, form.get('revision'), form.get('dailyLimit'));
    if (result === 'invalid') return fail(400, { error: 'error.invalidForm' as const });
    if (result === 'changed') return fail(409, { error: 'diagnostics.changed' as const });
    return { success: 'settings.saved' as const };
  }
};
