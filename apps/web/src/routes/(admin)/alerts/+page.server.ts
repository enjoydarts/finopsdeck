import { readForm } from '$lib/server/forms';
import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { alerts } from '$lib/server/data';

export const load: PageServerLoad = async ({ locals }) => ({ alerts: await alerts(locals.env.DB) });

export const actions: Actions = {
  resolve: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('alertId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    await locals.env.DB.prepare('UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL')
      .bind(new Date().toISOString(), id).run();
    return { success: 'alerts.updated' as const };
  }
};
