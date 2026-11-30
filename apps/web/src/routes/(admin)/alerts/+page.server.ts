import { readForm } from '$lib/server/forms';
import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { loadAlertHistory } from '$lib/server/alert-history';
import { resolveAlert } from '$lib/server/data';

export const load: PageServerLoad = async ({ locals }) => ({ alerts: await loadAlertHistory(locals.env.DB) });

export const actions: Actions = {
  resolve: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('alertId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    await resolveAlert(locals.env.DB, id, new Date().toISOString());
    return { success: 'alerts.updated' as const };
  }
};
