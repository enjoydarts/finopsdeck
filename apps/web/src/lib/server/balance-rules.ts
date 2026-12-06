import { addDecimal, multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { providerCatalog } from '../../../../../packages/providers/src/catalog.ts';
import type { ProviderObservation } from '../../../../../packages/plugin-sdk/src/types.ts';
import type { CollectionJob } from './collector.ts';
import { activeMoonshotWalletObservation } from './moonshot-wallet-visibility.ts';

const currencies = new Set(Intl.supportedValuesOf('currency'));
const realProviders = JSON.stringify(providerCatalog.filter((provider) => !provider.synthetic).map((provider) => provider.id));

interface BalanceTarget {
  resourceId: string;
  metricId: string;
  currency: string;
}
interface BalanceRule extends BalanceTarget {
  revision: string;
  threshold: string;
  notify: number;
}
interface Connection {
  connectionId: string;
  label: string;
  providerId: string;
}

const ruleColumns = 'r.revision, r.resource_id AS resourceId, r.metric_id AS metricId, r.currency, r.threshold, r.notify';
const liveBalance = `m.kind = 'balance' AND m.unit = 'money' AND m.source = 'api' AND m.quality = 'actual'
  AND ${activeMoonshotWalletObservation()}`;
const realConnection = 'c.provider_id IN (SELECT value FROM json_each(?1))';

export async function balanceRuleSettings(db: D1Database) {
  const [targets, rules] = await Promise.all([
    db.prepare(`SELECT c.id AS connectionId, c.label, c.provider_id AS providerId,
      m.resource_id AS resourceId, m.metric_id AS metricId, m.currency, m.value
      FROM connections c JOIN metric_current m ON m.connection_id = c.id WHERE ${realConnection} AND ${liveBalance}
      ORDER BY c.label, c.id, m.metric_id, m.resource_id, m.currency`).bind(realProviders).all<Connection & BalanceTarget & { value: string }>(),
    db.prepare(`SELECT c.id AS connectionId, c.label, c.provider_id AS providerId, ${ruleColumns}
      FROM balance_rules r JOIN connections c ON c.id = r.connection_id ORDER BY c.label, c.id`).all<Connection & BalanceRule>()
  ]);
  type Group = Connection & { targets: Array<BalanceTarget & { value: string }>; rule: BalanceRule | null };
  const groups = new Map<string, Group>();
  function groupFor({ connectionId, label, providerId }: Connection): Group {
    let group = groups.get(connectionId);
    if (!group) {
      group = { connectionId, label, providerId, targets: [], rule: null };
      groups.set(connectionId, group);
    }
    return group;
  }
  for (const row of targets.results) {
    const { resourceId, metricId, currency, value } = row;
    if (currencies.has(currency)) groupFor(row).targets.push({ resourceId, metricId, currency, value });
  }
  for (const row of rules.results) {
    const { revision, resourceId, metricId, currency, threshold, notify } = row;
    groupFor(row).rule = { revision, resourceId, metricId, currency, threshold, notify };
  }
  return [...groups.values()];
}

export function parseBalanceTarget(input: unknown): BalanceTarget | null {
  if (typeof input !== 'string') return null;
  try {
    const parts: unknown = JSON.parse(input);
    if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((part) => typeof part === 'string') ||
      !currencies.has(parts[2])) return null;
    return { resourceId: parts[0], metricId: parts[1], currency: parts[2] };
  } catch {
    return null;
  }
}

export async function saveBalanceRule(
  db: D1Database, connectionId: string, revision: string, target: BalanceTarget, amount: string, notify: boolean
): Promise<'saved' | 'invalid' | 'changed'> {
  if (amount.length > 128 || !/^\d+(?:\.\d+)?$/.test(amount) || amount.trim() !== amount ||
    !currencies.has(target.currency)) return 'invalid';
  const threshold = addDecimal(amount, '0');
  const eligible = `SELECT 1 FROM metric_current m JOIN connections c ON c.id = m.connection_id
    WHERE ${realConnection} AND m.connection_id = ?2 AND m.resource_id = ?3 AND m.metric_id = ?4
      AND m.currency = ?5 AND ${liveBalance}`;
  const args = [realProviders, connectionId, target.resourceId, target.metricId, target.currency, threshold,
    Number(notify), crypto.randomUUID()];
  if (!revision) {
    const { meta } = await db.prepare(`
      INSERT INTO balance_rules (connection_id, resource_id, metric_id, currency, threshold, notify, revision)
      SELECT ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE EXISTS (${eligible}) ON CONFLICT(connection_id) DO NOTHING
    `).bind(...args).run();
    return meta.changes ? 'saved' : 'changed';
  }
  const different = '(resource_id <> ?3 OR metric_id <> ?4 OR currency <> ?5 OR threshold <> ?6 OR notify <> ?7)';
  const { meta } = await db.prepare(`
    UPDATE balance_rules SET resource_id = ?3, metric_id = ?4, currency = ?5, threshold = ?6, notify = ?7,
      revision = CASE WHEN ${different} THEN ?8 ELSE revision END,
      active_alert_id = CASE WHEN ${different} THEN NULL ELSE active_alert_id END
    WHERE connection_id = ?2 AND revision = ?9 AND EXISTS (${eligible})
  `).bind(...args, revision).run();
  return meta.changes ? 'saved' : 'changed';
}

export async function removeBalanceRule(db: D1Database, connectionId: string, revision: string) {
  const { meta } = await db.prepare('DELETE FROM balance_rules WHERE connection_id = ? AND revision = ?')
    .bind(connectionId, revision).run();
  return Boolean(meta.changes);
}

export async function balanceAlertWrites(
  db: D1Database, job: CollectionJob, points: readonly ProviderObservation[]
): Promise<D1PreparedStatement[]> {
  const balances = points.filter((p) => p.kind === 'balance' && p.unit === 'money' && p.source === 'api' &&
    p.quality === 'actual' && p.observedAt === job.observedAt && p.currency && currencies.has(p.currency));
  if (!balances.length) return [];
  const rule = await db.prepare(`SELECT ${ruleColumns} FROM balance_rules r WHERE r.connection_id = ?`)
    .bind(job.connectionId).first<BalanceRule>();
  if (!rule) return [];
  const point = balances.find((p) => p.resourceId === rule.resourceId && p.metricId === rule.metricId && p.currency === rule.currency);
  if (!point) return [];
  const difference = subtractDecimal(point.value, rule.threshold);
  const low = difference === '0' || difference.startsWith('-');
  if (!low) {
    const recovery = subtractDecimal(point.value, multiplyDecimal(rule.threshold, '1.05'));
    if (recovery === '0' || recovery.startsWith('-')) return [];
  }

  // The metric and wallet receipt writes precede these statements. The opening trigger records the payer epoch.
  // A changed rule, new sample or stale collection cannot open or close an episode.
  const guardedRule = `SELECT r.* FROM balance_rules r JOIN connections c ON c.id = r.connection_id
    JOIN metric_current m USING (connection_id, resource_id, metric_id, currency)
    WHERE ${realConnection} AND c.id = ?2 AND c.generation = ?3 AND c.lease_token = ?4 AND c.status <> 'paused'
      AND r.revision = ?5 AND m.observed_at = ?6 AND m.value = ?7 AND ${liveBalance}
      AND (c.last_collected_at IS NULL OR c.last_collected_at < ?6)`;
  const args = [realProviders, job.connectionId, job.generation, job.leaseToken, rule.revision, job.observedAt, point.value];
  if (low) return [db.prepare(`
    INSERT INTO alerts (id, connection_id, kind, created_at)
    SELECT ?8, connection_id, 'low_balance', ?6 FROM (${guardedRule}) WHERE active_alert_id IS NULL
    ON CONFLICT DO NOTHING
  `).bind(...args, crypto.randomUUID())];

  return [
    db.prepare(`UPDATE alerts SET resolved_at = ?6 WHERE id IN (SELECT active_alert_id FROM (${guardedRule}))
      AND resolved_at IS NULL`).bind(...args),
    db.prepare(`UPDATE balance_rules SET active_alert_id = NULL WHERE connection_id IN (SELECT connection_id FROM (${guardedRule}))
      AND active_alert_id IS NOT NULL`).bind(...args)
  ];
}
