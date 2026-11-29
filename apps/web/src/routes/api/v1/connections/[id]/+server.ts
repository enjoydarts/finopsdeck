import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { t } from '$lib/i18n';
import { connection, metrics } from '$lib/server/data';

export const GET: RequestHandler = async ({ locals, params }) => {
  const db = locals.env.DB;
  const found = await connection(db, params.id);
  if (!found) return json({ error: { code: 'not_found', message: t(locals.locale, 'error.connectionNotFound') } }, { status: 404 });
  return json({ data: { connection: found, metrics: await metrics(db, params.id) } });
};
