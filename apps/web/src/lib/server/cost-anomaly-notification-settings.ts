export async function getCostAnomalyNotificationSettings(db: D1Database): Promise<{ enabled: boolean; ociConnectionId: string | null }> {
  const row = await db.prepare('SELECT enabled, oci_connection_id AS ociConnectionId FROM cost_anomaly_notification_settings WHERE id = 1')
    .first<{ enabled: number; ociConnectionId: string | null }>();
  return { enabled: row?.enabled === 1, ociConnectionId: row?.ociConnectionId ?? null };
}

export async function setCostAnomalyNotifications(
  db: D1Database, enabled: boolean, ociConnectionId?: string | null
): Promise<boolean> {
  if (ociConnectionId === undefined) {
    await db.prepare('UPDATE cost_anomaly_notification_settings SET enabled = ?1 WHERE id = 1 AND enabled <> ?1')
      .bind(Number(enabled)).run();
    return true;
  }
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET enabled = ?1, oci_connection_id = ?2
    WHERE id = 1 AND (?2 IS NULL OR EXISTS (SELECT 1 FROM connections WHERE id = ?2 AND provider_id = 'oci'))
    RETURNING id
  `).bind(Number(enabled), ociConnectionId).first<{ id: number }>();
  return saved !== null;
}
