import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { t } from '$lib/i18n';
import { collectionInventory, connection, metrics } from '$lib/server/data';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const db = locals.env.DB;
  const found = await connection(db, params.id);
  if (!found) error(404, t(locals.locale, 'error.connectionNotFound'));
  const requestedPage = url.searchParams.get('databases') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(requestedPage) ? Number(requestedPage) : 1;
  const [inventory, history] = await Promise.all([
    found.providerId === 'cloudflare' ? collectionInventory(db, found.id, 'cloudflare.d1_storage', page) : null,
    metrics(db, found.id, true, 168)
  ]);
  const current = inventory?.available ? [] : await metrics(db, found.id);
  return { connection: found, metrics: current, history, inventory };
};
