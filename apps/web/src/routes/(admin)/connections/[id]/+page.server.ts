import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { t } from '$lib/i18n';
import { connection, metrics } from '$lib/server/data';

export const load: PageServerLoad = async ({ locals, params }) => {
  const db = locals.env.DB;
  const [found, current, history] = await Promise.all([
    connection(db, params.id), metrics(db, params.id), metrics(db, params.id, true, 168)
  ]);
  if (!found) error(404, t(locals.locale, 'error.connectionNotFound'));
  return { connection: found, metrics: current, history };
};
