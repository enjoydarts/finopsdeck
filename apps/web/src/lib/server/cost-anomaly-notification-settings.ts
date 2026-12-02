export async function getCostAnomalyNotificationSettings(db: D1Database): Promise<{ enabled: boolean }> {
  const row = await db.prepare('SELECT enabled FROM cost_anomaly_notification_settings WHERE id = 1')
    .first<{ enabled: number }>();
  return { enabled: row?.enabled === 1 };
}

export async function setCostAnomalyNotifications(db: D1Database, enabled: boolean): Promise<void> {
  await db.prepare(`UPDATE cost_anomaly_notification_settings SET enabled = ?1 WHERE id = 1 AND enabled <> ?1`)
    .bind(Number(enabled)).run();
}
