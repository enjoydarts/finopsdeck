export async function getCostAnomalyNotificationSettings(db: D1Database) {
  const row = await db.prepare(`
    SELECT enabled, oci_connection_id AS ociConnectionId, oci_dimension_digest_enabled AS ociDimensionDigestEnabled
    FROM cost_anomaly_notification_settings WHERE id = 1
  `).first<{ enabled: number; ociConnectionId: string | null; ociDimensionDigestEnabled: number }>();
  return {
    enabled: row?.enabled === 1,
    ociConnectionId: row?.ociConnectionId ?? null,
    ociDimensionDigestEnabled: row?.ociDimensionDigestEnabled === 1
  };
}

export async function setCostAnomalyNotifications(
  db: D1Database, enabled: boolean, ociConnectionId?: string | null, ociDimensionDigestEnabled?: boolean
): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET enabled = ?1,
      oci_connection_id = CASE WHEN ?3 = 1 THEN ?2 ELSE oci_connection_id END,
      oci_dimension_digest_enabled = COALESCE(?4, oci_dimension_digest_enabled)
    WHERE id = 1 AND (?2 IS NULL OR EXISTS (SELECT 1 FROM connections WHERE id = ?2 AND provider_id = 'oci'))
    RETURNING id
  `).bind(Number(enabled), ociConnectionId ?? null, Number(ociConnectionId !== undefined),
    ociDimensionDigestEnabled === undefined ? null : Number(ociDimensionDigestEnabled)).first<{ id: number }>();
  return saved !== null;
}

export async function getCloudflareCostAnomalyConnection(db: D1Database): Promise<string | null> {
  const row = await db.prepare(`
    SELECT cloudflare_connection_id AS connectionId FROM cost_anomaly_notification_settings WHERE id = 1
  `).first<{ connectionId: string | null }>();
  return row?.connectionId ?? null;
}

export async function setCloudflareCostAnomalyConnection(db: D1Database, id: string | null): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id = ?1
    WHERE id = 1 AND (?1 IS NULL OR EXISTS (SELECT 1 FROM connections WHERE id = ?1 AND provider_id = 'cloudflare'))
    RETURNING id
  `).bind(id).first<{ id: number }>();
  return saved !== null;
}
