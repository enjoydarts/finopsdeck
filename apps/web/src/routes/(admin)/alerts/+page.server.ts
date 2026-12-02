import { readForm } from '$lib/server/forms';
import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { loadAlertHistory } from '$lib/server/alert-history';
import { resolveAlert } from '$lib/server/data';

export const load: PageServerLoad = async ({ locals, url }) => {
  const ids = url.searchParams.getAll('alert');
  const focused = z.uuid().safeParse(ids.length === 1 ? ids[0] : undefined);
  return { alerts: await loadAlertHistory(locals.env.DB,focused.success ? focused.data.toLowerCase() : undefined) };
};

export const actions: Actions = {
  resolve: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('alertId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    await resolveAlert(locals.env.DB, id, new Date().toISOString());
    return { success: 'alerts.updated' as const };
  }
};
