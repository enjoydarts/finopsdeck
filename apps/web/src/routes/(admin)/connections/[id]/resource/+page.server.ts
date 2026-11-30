import { error } from '@sveltejs/kit';
import { cardDefinitions } from '../card-definitions.server';
import { t } from '$lib/i18n';
import { connection, queryMetrics } from '$lib/server/data';
import { loadConnectionCostRecords } from '$lib/server/cost-records';
import { listQuotaWindows } from '$lib/server/quota-windows';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const db = locals.env.DB;
  const found = await connection(db, params.id);
  if (!found) error(404, t(locals.locale, 'error.connectionNotFound'));
  const resourceId = url.searchParams.get('resource');
  if (!resourceId) error(404, t(locals.locale, 'providerDashboard.resourceMissing'));
  const scope = { connectionId: found.id, resourceId, resourceScoped: true };
  const kinds = ['balance','cost','counter','delta','gauge','period_total'];
  const [inventory, current, history, costs, quotas, records] = await Promise.all([
    db.prepare('SELECT name FROM collection_resources WHERE connection_id = ? AND resource_id = ?')
      .bind(found.id, resourceId).first<{ name: string }>(),
    queryMetrics(db, { ...scope, kinds, limit: 500 }),
    queryMetrics(db, { ...scope, kinds, history: true, limit: 168 }),
    queryMetrics(db, { ...scope, history: true, reportingWindow: true, kinds: ['cost'], limit: 168 }),
    listQuotaWindows(db, { authenticated: locals.authenticated, connectionId: found.id, scopeId: resourceId }),
    loadConnectionCostRecords(db, found.id, { resourceId })
  ]);
  const windows = quotas.filter((quota) => quota.scope === 'resource');
  if (!inventory && !history.length && !current.length && !windows.length && !records.length) {
    error(404, t(locals.locale, 'providerDashboard.resourceMissing'));
  }
  return { connection: found, definitions: cardDefinitions(found.providerId, current), resourceId, name: inventory?.name ?? resourceId, current, history, costs, windows, records };
};
