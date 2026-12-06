import { activePosthogInvoiceMetric, activePosthogInvoiceResource } from '$lib/server/posthog-invoice-voids';

export async function resourceList(db: D1Database, connectionId: string, page: number, providerId: string) {
  const pageSize = 50;
  const activeInventory = providerId === 'posthog' ? `AND ${activePosthogInvoiceResource('m')}` : '';
  const activeObservations = providerId === 'posthog' ? `AND ${activePosthogInvoiceMetric('m')}` : '';
  const { results } = await db.prepare(`
    WITH ids AS (
      SELECT m.resource_id FROM collection_resources m WHERE m.connection_id = ? ${activeInventory}
      UNION
      SELECT DISTINCT m.resource_id FROM observations m WHERE m.connection_id = ? AND m.coverage = 'resource' ${activeObservations}
    )
    SELECT ids.resource_id AS id, COALESCE(r.name, ids.resource_id) AS name
    FROM ids LEFT JOIN collection_resources r ON r.connection_id = ? AND r.resource_id = ids.resource_id
    ORDER BY ids.resource_id LIMIT ? OFFSET ?
  `).bind(connectionId, connectionId, connectionId, pageSize + 1, (page - 1) * pageSize)
    .all<{ id: string; name: string }>();
  return { rows: results.slice(0, pageSize), page, hasNext: results.length > pageSize };
}
