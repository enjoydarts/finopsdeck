export async function resourceList(db: D1Database, connectionId: string, page: number) {
  const pageSize = 50;
  const { results } = await db.prepare(`
    WITH ids AS (
      SELECT resource_id FROM collection_resources WHERE connection_id = ?
      UNION
      SELECT DISTINCT resource_id FROM observations WHERE connection_id = ? AND coverage = 'resource'
    )
    SELECT ids.resource_id AS id, COALESCE(r.name, ids.resource_id) AS name
    FROM ids LEFT JOIN collection_resources r ON r.connection_id = ? AND r.resource_id = ids.resource_id
    ORDER BY ids.resource_id LIMIT ? OFFSET ?
  `).bind(connectionId, connectionId, connectionId, pageSize + 1, (page - 1) * pageSize)
    .all<{ id: string; name: string }>();
  return { rows: results.slice(0, pageSize), page, hasNext: results.length > pageSize };
}
