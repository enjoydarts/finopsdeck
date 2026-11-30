import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { utcCalendarMonth, type CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { providerResourceKey } from './provider-resource.ts';

const fields = {
  source_record_key:'sourceRecordKey',source_revision:'sourceRevision',mapping_version:'mappingVersion',
  focus_input_version:'focusInputVersion',source_type:'sourceType',source_ref:'sourceRef',billing_account_key:'billingAccountKey',
  billing_currency:'billingCurrency',billing_period_start:'billingPeriodStart',billing_period_end:'billingPeriodEnd',
  charge_period_start:'chargePeriodStart',charge_period_end:'chargePeriodEnd',billed_cost:'billedCost',effective_cost:'effectiveCost',
  list_cost:'listCost',contracted_cost:'contractedCost',reported_cost:'reportedCost',estimated_cost:'estimatedCost',manual_cost:'manualCost',
  service_name:'serviceName',resource_id:'resourceId',metric_id:'metricId',grain:'grain',scope:'scope',
  completeness:'completeness',observed_at:'observedAt'
} as const satisfies Record<string, keyof CostRecord>;
const fieldEntries = Object.entries(fields);
const columns = fieldEntries.map(([field]) => field);
const select = fieldEntries.map(([field, key]) => `m.${field} AS ${key}`).join(', ');

export function costRecordWrites(db: D1Database, job: { connectionId:string; generation:number; leaseToken:string; historyDate?:string }, records: readonly CostRecord[]) {
  const statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < records.length; offset += 64) {
    const rows = records.slice(offset,offset + 64).filter(record => record.connectionId === job.connectionId)
      .map(record => fieldEntries.map(([,key]) => record[key]));
    if (rows.length === 0) continue;
    const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
      WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';
    statements.push(db.prepare(`INSERT INTO cost_records (connection_id, ${columns.join(', ')})
      SELECT c.id, ${columns.map((_,index) => `r.value ->> '$[${index}]'`).join(', ')}
      FROM connections c CROSS JOIN json_each(?) r
      WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused' ${historyGuard}
      ON CONFLICT (connection_id, source_record_key) DO UPDATE SET
        ${columns.slice(1).map(column => `${column} = excluded.${column}`).join(', ')}
      WHERE COALESCE(excluded.source_revision,excluded.observed_at) > COALESCE(cost_records.source_revision,cost_records.observed_at)
        OR (COALESCE(excluded.source_revision,excluded.observed_at) = COALESCE(cost_records.source_revision,cost_records.observed_at)
          AND excluded.observed_at > cost_records.observed_at)
    `).bind(JSON.stringify(rows),job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : [])));
  }
  return statements;
}

export async function loadConnectionCostRecords(db: D1Database, connectionId: string, options: {resourceId?:string;limit?:number} = {}) {
  const scoped = options.resourceId !== undefined;
  const response = await db.prepare(`SELECT m.connection_id AS connectionId, ${select} FROM cost_records m
    WHERE m.connection_id = ? ${scoped ? "AND m.scope = 'resource' AND m.resource_id = ?" : ''}
    ORDER BY COALESCE(m.charge_period_start,m.billing_period_start,m.observed_at) DESC,m.source_record_key LIMIT ?`)
    .bind(connectionId,...(scoped ? [options.resourceId!] : []),options.limit ?? 100).all<CostRecord>();
  // Billing account hashes and stable source keys are internal reconciliation metadata.
  return response.results.map(({billingAccountKey: _account, sourceRecordKey: _key, ...record}) => record);
}

export interface MonthlyRow extends CostRecord {providerId:string}
interface ConnectedScope {id:string;providerId:string}
type Totals = {currency:string; amount:string}[];

export function sumCurrency(rows: readonly MonthlyRow[]): Totals {
  const sums = new Map<string,string>();
  for (const { billedCost,billingCurrency } of rows) {
    if (billedCost !== null) sums.set(billingCurrency,addDecimal(sums.get(billingCurrency) ?? '0',billedCost));
  }
  return [...sums].sort(([a],[b]) => a.localeCompare(b)).map(([currency,amount]) => ({currency,amount}));
}

export function selectMonthlyCostRows(rows: readonly MonthlyRow[], connections: readonly ConnectedScope[]) {
  const providers = Map.groupBy(connections,connection => connection.providerId);
  const scoped = new Map<string,MonthlyRow[]>();
  let ambiguous = false;
  for (const row of rows) {
    const identity = row.scope === 'resource' && row.resourceId
      ? providerResourceKey(row.providerId,row.connectionId,row.resourceId) : row.billingAccountKey;
    // Account reports without a stable identity are ambiguous if another connection can overlap them.
    if (!identity && (providers.get(row.providerId)?.length ?? 0) > 1) {
      ambiguous = true;
      continue;
    }
    const key = JSON.stringify([row.providerId,row.scope,identity ?? row.connectionId,row.billingCurrency]);
    const group = scoped.get(key) ?? [];
    group.push(row);
    scoped.set(key,group);
  }
  const selected: MonthlyRow[] = [];
  for (const group of scoped.values()) {
    const rollup = group.filter(row => row.grain === 'month_to_date').sort(latestFirst)[0];
    if (rollup) selected.push(rollup);
    const byDay = Map.groupBy(group.filter(row => row.grain === 'daily' && row.chargePeriodStart &&
      (!rollup || row.chargePeriodStart >= rollup.observedAt)),row => row.chargePeriodStart);
    for (const day of byDay.values()) {
      const latest = day.sort(latestFirst)[0]!;
      const snapshot = day.filter(row => row.connectionId === latest.connectionId && row.observedAt === latest.observedAt);
      // The latest complete source revision supplies either one aggregate or disjoint products.
      const aggregate = snapshot.find(row => row.metricId === 'cloudflare.daily_billed_usage_cost');
      selected.push(...(aggregate ? [aggregate] : snapshot));
    }
  }
  // An account report and a resource report in the same currency may cover the same spend.
  const providerCurrency = (row: MonthlyRow) => JSON.stringify([row.providerId,row.billingCurrency]);
  const accounts = new Set(selected.filter(row => row.scope === 'account').map(providerCurrency));
  const billable = selected.filter(row => row.scope === 'account' || !accounts.has(providerCurrency(row)));
  return {selected,billable,ambiguous:ambiguous || billable.length < selected.length};
}

export function summarizeCostRows(rows: readonly MonthlyRow[], connections: readonly ConnectedScope[]) {
  const {billable:selected} = selectMonthlyCostRows(rows,connections);
  const byConnection = Object.fromEntries([...Map.groupBy(selected,row => row.connectionId)]
    .map(([id, costs]) => [id,sumCurrency(costs)]));
  const byProvider = Object.fromEntries([...Map.groupBy(selected,row => row.providerId)]
    .map(([id,costs]) => [id,sumCurrency(costs)]));
  const latest = selected.reduce<string | null>((value, row) => value === null || row.observedAt > value ? row.observedAt : value,null);
  return {totals:sumCurrency(selected),byConnection,byProvider,coveredConnections:Object.keys(byConnection).length,latest};
}

function latestFirst(a: MonthlyRow, b: MonthlyRow) {
  return (b.sourceRevision ?? b.observedAt).localeCompare(a.sourceRevision ?? a.observedAt) ||
    b.observedAt.localeCompare(a.observedAt) || a.connectionId.localeCompare(b.connectionId);
}

export function monthlyCostQuery(db: D1Database, periodStart: string, asOf: string,
  scope?: {providerId:string; connectionIds:readonly string[]; resourceId?:string}) {
  const filters = scope ? "AND c.provider_id = ? AND m.connection_id IN (SELECT value FROM json_each(?))" : '';
  const byResource = scope?.resourceId !== undefined;
  return db.prepare(`SELECT m.connection_id AS connectionId, c.provider_id AS providerId, ${select} FROM cost_records m
    JOIN connections c ON c.id = m.connection_id
    WHERE m.billed_cost IS NOT NULL AND m.observed_at <= ? AND
      ((m.grain = 'daily' AND m.charge_period_start >= ? AND m.charge_period_end <= ?)
      OR (m.grain = 'month_to_date' AND m.billing_period_start = ?))
      ${filters} ${byResource ? "AND m.scope = 'resource' AND m.resource_id = ?" : ''} LIMIT 5001`)
    .bind(asOf,periodStart,asOf,periodStart,...(scope ? [scope.providerId,JSON.stringify(scope.connectionIds)] : []),
      ...(byResource ? [scope!.resourceId!] : [])).all<MonthlyRow>();
}

export async function loadMonthlyCosts(db: D1Database, now = new Date()) {
  const asOf = now.toISOString();
  const {periodStart,periodEnd} = utcCalendarMonth(asOf);
  const [points, connections] = await Promise.all([
    monthlyCostQuery(db,periodStart,asOf),
    db.prepare("SELECT id, provider_id AS providerId FROM connections WHERE provider_id <> 'fixture'").all<ConnectedScope>()
  ]);
  const truncated = points.results.length > 5000;
  return {
    ...summarizeCostRows(truncated ? [] : points.results,connections.results),
    truncated,periodStart,periodEnd,connections:connections.results.length
  };
}
