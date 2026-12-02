import { alerts, findAlert } from './data.ts';

type Delivery = {
  alertId: string;
  thresholdEvent: number;
  channel: 'slack' | 'discord';
  state: 'pending' | 'sent' | 'failed' | 'unconfirmed';
};

type BalanceReading = {
  alertId: string; providerId: string; resourceId: string; metricId: string;
  currency: string; amount: string; threshold: string;
};

export async function loadAlertHistory(db: D1Database, focusedId?: string) {
  const events = await alerts(db);
  if (focusedId && !events.some(event => event.id === focusedId)) {
    const selected = await findAlert(db,focusedId);
    if (selected) events.unshift(selected);
  }
  if (!events.length) return [];
  const ids = JSON.stringify(events.map(event => event.id));
  const [deliveries, readings] = await Promise.all([
    db.prepare(`SELECT alert_id AS alertId, 0 AS thresholdEvent, channel, state FROM notification_outbox
        WHERE alert_id IN (SELECT value FROM json_each(?1))
      UNION ALL
      SELECT threshold_alert_id, 1, channel, state FROM notification_outbox
        WHERE threshold_alert_id IN (SELECT value FROM json_each(?1))
      ORDER BY channel`).bind(ids).all<Delivery>(),
    db.prepare(`SELECT d.alert_id AS alertId, c.provider_id AS providerId, d.resource_id AS resourceId,
        d.metric_id AS metricId, d.currency, d.amount, d.threshold
      FROM balance_alert_details d JOIN alerts a ON a.id = d.alert_id JOIN connections c ON c.id = a.connection_id
      WHERE d.alert_id IN (SELECT value FROM json_each(?))`).bind(ids).all<BalanceReading>()
  ]);
  const balances = new Map(readings.results.map(reading => [reading.alertId, reading]));

  return events.map(event => {
    const thresholdEvent = event.kind === 'quota_threshold' || event.kind === 'budget_threshold';
    const balance = event.kind === 'low_balance' ? balances.get(event.id) : undefined;
    const reading = event.details ?? (balance ? { ...balance, unit: 'money', limit: balance.threshold, periodEnd: null } : null);
    const critical = event.kind === 'connection_failed' || event.kind === 'budget_threshold'
      || (event.kind === 'quota_threshold' && reading?.threshold === '100');
    return {
      ...event, reading, critical,
      deliveries: deliveries.results.filter(row => row.alertId === event.id && Boolean(row.thresholdEvent) === thresholdEvent)
    };
  });
}
