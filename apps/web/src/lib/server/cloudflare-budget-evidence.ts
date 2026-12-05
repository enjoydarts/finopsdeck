import { previousUtcDay, utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { cloudflareBudgetDailyAmounts, conflictingPartition, receiptBytesLimit, samePayerPeer, storedInstant } from './cloudflare-cost-evidence.ts';
export { isCloudflareBudgetMetric } from './cloudflare-cost-evidence.ts';
import { cloudflareDailyBillingDate } from './cloudflare-daily-billing.ts';
import { connectionLimit } from './connection-limit.ts';

export interface CloudflareBudgetReceipt {
  date:string; observedAt:string; account:string|null; charges:string|null;
}

export interface CloudflareBudgetProof {
  account:string;
  days:Array<[date:string,observedAt:string]>;
  absentDate?:string;
  closedBefore?:string;
}

interface Target {metricId:string; currency:string; proof:CloudflareBudgetProof}
interface Assessment {amount:string; observedAt:string; lastDayAmount:string; proof:CloudflareBudgetProof}
export interface CloudflareBudgetScope {
  connectionId:string; label:string; periodStart:string; periodEnd:string; through:string; latestReceiptAt:string|null;
  targets:Target[]; assessments:Map<string,Assessment>;
}

export const cloudflareBudgetKey = (metricId:string,currency:string) => JSON.stringify([metricId,currency]);
const dayMs = 86_400_000;
const midnight = (date:string) => date+'T00:00:00.000Z';
const readBytesLimit = 2 * 1024 * 1024;
type Pending = {connectionId:string;receipt:CloudflareBudgetReceipt};
type ReceiptRow = CloudflareBudgetReceipt & {connectionId:string;label:string;conflicts:string};

function validReceiptStamp(date:string,observedAt:string,asOf:string) {
  return storedInstant(midnight(date)) && storedInstant(observedAt) && observedAt <= asOf &&
    Date.parse(midnight(date)) + dayMs <= Date.parse(observedAt);
}

// All proof stamps identify the immutable financial portion of a receipt. A later same-payer receipt
// on a different connection can independently invalidate just this native-currency partition.
function peerDisagrees(currency:string) {
  return `CASE WHEN peer.charges IS NULL OR length(CAST(peer.charges AS BLOB))>${receiptBytesLimit}
    OR NOT json_valid(peer.charges) THEN 1 WHEN json_type(peer.charges)<>'array' THEN 1
    WHEN peer.charges IS r.charges THEN 0
    WHEN EXISTS (SELECT 1 FROM json_each(peer.charges) item WHERE CASE WHEN item.type<>'array' THEN 1
      ELSE json_type(item.value,'$[0]') IS NOT 'text' OR (item.value ->> 0) NOT GLOB '[A-Z][A-Z][A-Z]' END) THEN 1
    ELSE ${conflictingPartition('charges',currency)} END`;
}

export function cloudflareBudgetProofCurrent(proof:string,connection:string,currency:string,subscriptionScope?:string) {
  const rowScope = subscriptionScope ? `r.subscription_scope IS NOT ${subscriptionScope} OR ` : '';
  const peerScope = subscriptionScope ? `peer.subscription_scope IS NOT ${subscriptionScope} OR ` : '';
  return `(json_type(${proof},'$.account')='text' AND json_array_length(${proof},'$.days') BETWEEN 1 AND 31
    AND NOT EXISTS (SELECT 1 FROM json_each(${proof},'$.days') budget_stamp
      LEFT JOIN cloudflare_daily_billing_receipts r ON r.connection_id=${connection}
        AND r.charge_date=budget_stamp.value ->> 0 AND r.observed_at=budget_stamp.value ->> 1
        AND r.billing_account_key=(${proof} ->> '$.account')
      WHERE r.charges IS NULL OR ${rowScope}EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts peer
        WHERE ${samePayerPeer} AND (${peerScope}${peerDisagrees(currency)})))
    AND NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts payer
      WHERE payer.connection_id=${connection} AND payer.charge_date>=substr((${proof} ->> '$.days[0][0]'),1,7)||'-01'
        AND payer.charge_date<(${proof} ->> '$.closedBefore') AND payer.billing_account_key IS NOT NULL
        AND payer.billing_account_key<>(${proof} ->> '$.account')
        AND payer.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',payer.observed_at)
        AND payer.observed_at>=strftime('%Y-%m-%dT%H:%M:%fZ',payer.charge_date,'+1 day'))
    AND NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts early WHERE early.connection_id=${connection}
      AND early.charge_date=(${proof} ->> '$.absentDate')))`;
}

type BudgetEvidenceRow = {
  connectionId:string;label:string|null;date:string;observedAt:string;account:string|null;rawId:number|null;lines:string|null;
};

function peerPartition(row:BudgetEvidenceRow) {
  const lines = JSON.parse(row.lines!) as Array<string|null>;
  const grouped = new Map<string,string[]>();
  let identifiable = true;
  for (const line of lines) {
    const code:unknown = line && JSON.parse(line)[0];
    if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code)) {
      identifiable = false;
      continue;
    }
    const partition = grouped.get(code) ?? [];
    partition.push(line!);
    grouped.set(code,partition);
  }
  // SQLite supplies individual JSON lines to preserve stored representations exactly during comparison.
  const partitions = new Map([...grouped].map(([code,partition])=>[code,JSON.stringify(partition.sort())]));
  return {row,identifiable,partitions,charges:'['+lines.map(line=>line ?? 'null').join(',')+']'};
}

function reconcilePeers(rows:BudgetEvidenceRow[]):ReceiptRow[] {
  const own = new Map<string,ReceiptRow>();
  const groups = new Map<string,BudgetEvidenceRow[]>();
  const key = (id:string,date:string) => JSON.stringify([id,date]);
  for (const row of rows) {
    if (row.label !== null) {
      own.set(key(row.connectionId,row.date),{...row,label:row.label,charges:null,conflicts:'[]'});
    } else {
      const groupKey = key(row.account!,row.date);
      const group = groups.get(groupKey) ?? [];
      group.push(row);
      groups.set(groupKey,group);
    }
  }
  for (const group of groups.values()) {
    group.sort((a,b)=>a.observedAt < b.observedAt ? 1 : a.observedAt > b.observedAt ? -1 : 0);
    const signatures = new Map<string,number>();
    const malformed = new Map<number,number>();
    let count = 0;
    for (const tied of Map.groupBy(group,row=>row.observedAt).values()) {
      const peers = tied.map(peerPartition);
      // All receipts at the same stamp must be counted before assessing any member of the tie.
      count += peers.length;
      for (const {row,identifiable,partitions} of peers) {
        if (identifiable) {
          for (const signature of partitions.values()) signatures.set(signature,(signatures.get(signature) ?? 0)+1);
        } else {
          malformed.set(row.rawId!,(malformed.get(row.rawId!) ?? 0)+1);
        }
      }
      for (const {row,identifiable,partitions,charges} of peers) {
        const selected = own.get(key(row.connectionId,row.date));
        if (!selected) continue;
        selected.charges = charges;
        const exact = identifiable ? 0 : malformed.get(row.rawId!)!;
        selected.conflicts = JSON.stringify([...partitions].filter(([,signature])=>
          (signatures.get(signature) ?? 0)+exact < count).map(([code])=>code));
      }
    }
  }
  return [...own.values()];
}

function assessConnection(rows:ReceiptRow[],now:Date,periodStart:string,periodEnd:string):CloudflareBudgetScope {
  const asOf = now.toISOString();
  const today = midnight(asOf.slice(0,10));
  const yesterday = previousUtcDay(asOf).periodStart;
  const receipts = rows.filter(row=>row.date && validReceiptStamp(row.date,row.observedAt,asOf));
  const due = cloudflareDailyBillingDate(now.getTime()) !== null || rows.some(row=>row.date === yesterday.slice(0,10))
    ? today : yesterday;
  const through = due > periodStart ? due : periodStart;
  const latestReceiptAt = receipts.reduce<string|null>((at,row)=>at === null || at < row.observedAt ? row.observedAt : at,null);
  const {connectionId,label} = rows[0]!;
  const scope:CloudflareBudgetScope = {connectionId,label,periodStart,periodEnd,through,latestReceiptAt,targets:[],assessments:new Map()};
  const accounts = new Set(receipts.map(row=>row.account).filter(account=>account !== null));
  if (accounts.size !== 1) return scope;
  const account = [...accounts][0]!;
  if (!account) return scope;
  const amounts = receipts.filter(r=>r.account === account).flatMap(r=>cloudflareBudgetDailyAmounts(r,periodStart));
  const expected = (Date.parse(through)-Date.parse(periodStart))/dayMs;
  const closedBefore = today.slice(0,10);
  for (const [key,days] of Map.groupBy(amounts,day=>cloudflareBudgetKey(day.metricId,day.currency))) {
    days.sort((a,b)=>a.date.localeCompare(b.date));
    const last = days.at(-1)!;
    scope.targets.push({metricId:last.metricId,currency:last.currency,proof:{account,closedBefore,days:[[last.date,last.observedAt]]}});
    if (days.length !== expected) continue;
    const proof:CloudflareBudgetProof = {account,closedBefore,days:days.map(day=>[day.date,day.observedAt])};
    if (through < today) proof.absentDate = yesterday.slice(0,10);
    const observedAt = days.reduce((at,day)=>at > day.observedAt ? at : day.observedAt,last.observedAt);
    scope.assessments.set(key,{amount:days.reduce((sum,day)=>addDecimal(sum,day.amount),'0'),lastDayAmount:last.amount,observedAt,proof});
  }
  return scope;
}

export async function loadCloudflareBudgetEvidence(db:D1Database,now:Date,connectionIds?:readonly string[],pending?:Pending):
Promise<Map<string,CloudflareBudgetScope>> {
  const scopes = new Map<string,CloudflareBudgetScope>();
  if (connectionIds && (!connectionIds.length || connectionIds.length > connectionLimit)) return scopes;
  const asOf = now.toISOString();
  const {periodStart,periodEnd} = utcCalendarMonth(asOf);
  const receipt = pending?.receipt;
  const overlay = receipt && validReceiptStamp(receipt.date,receipt.observedAt,asOf) ? receipt : null;
  const pendingCharges = overlay?.charges;
  const charges = pendingCharges && new TextEncoder().encode(pendingCharges).length <= receiptBytesLimit ? pendingCharges : null;

  // Enumerate only existing receipts in this calendar month. Select one winner per connection/date,
  // including the pending write, before reading any peer partition. A tied write keeps the stored charges.
  // For each receipt, count all same-payer peers at its stamp or later (including itself and ties).
  // Compare that count with peers having the same sorted currency partition. Missing currency rows
  // therefore disagree. A receipt with an unidentified currency can agree only by exact payload.
  // Size relevant peers before loading their charges. Admit complete payer/day groups smallest first,
  // so an oversized group leaves unrelated evidence and receipt timestamps available.
  const {results} = await db.prepare(`WITH accounts AS MATERIALIZED (
      SELECT id,label FROM connections WHERE provider_id='cloudflare'
        ${connectionIds ? 'AND id IN (SELECT value FROM json_each(?1))' : ''} LIMIT ${connectionLimit+1}
    ), incoming(connection_id,charge_date,observed_at,billing_account_key,charges) AS MATERIALIZED (
      SELECT ?5,?6,?7,?8,?9 WHERE ?6>=?2 AND ?6<?3 AND NOT EXISTS (
        SELECT 1 FROM cloudflare_daily_billing_receipts old WHERE old.connection_id=?5 AND old.charge_date=?6 AND old.observed_at>=?7)
    ), selected AS MATERIALIZED (
      SELECT r.connection_id,r.charge_date,r.observed_at,r.billing_account_key,octet_length(r.charges) AS bytes,0 AS overlay
      FROM accounts a CROSS JOIN cloudflare_daily_billing_receipts r
      WHERE r.connection_id=a.id AND r.charge_date>=?2 AND r.charge_date<?3
        AND NOT EXISTS (SELECT 1 FROM incoming i WHERE i.connection_id=r.connection_id AND i.charge_date=r.charge_date)
      UNION ALL
      SELECT i.connection_id,i.charge_date,i.observed_at,i.billing_account_key,length(CAST(i.charges AS BLOB)),1
      FROM incoming i JOIN accounts a ON a.id=i.connection_id
      LIMIT ${connectionLimit*31+1}
    ), room AS (SELECT count(*)<=${connectionLimit*31} AND coalesce(sum(bytes),0)<=${readBytesLimit}
        AND (SELECT count(*) FROM accounts)<=${connectionLimit} AS ok FROM selected),
    payer_days AS MATERIALIZED (
      SELECT billing_account_key,charge_date,min(observed_at) AS earliest FROM selected
      WHERE billing_account_key IS NOT NULL AND observed_at<=?4 AND bytes BETWEEN 1 AND ${receiptBytesLimit}
      GROUP BY billing_account_key,charge_date
    ), peer_sizes AS MATERIALIZED (
      SELECT peer.connection_id,peer.charge_date,peer.billing_account_key,peer.observed_at,octet_length(peer.charges) AS bytes,0 AS overlay
      FROM payer_days d CROSS JOIN cloudflare_daily_billing_receipts peer
      WHERE peer.billing_account_key=d.billing_account_key AND peer.charge_date=d.charge_date
        AND peer.observed_at BETWEEN d.earliest AND ?4
        AND NOT EXISTS (SELECT 1 FROM incoming i WHERE i.connection_id=peer.connection_id AND i.charge_date=peer.charge_date)
      UNION ALL
      SELECT i.connection_id,i.charge_date,i.billing_account_key,i.observed_at,octet_length(i.charges),1 FROM incoming i JOIN payer_days d
        ON d.billing_account_key=i.billing_account_key AND d.charge_date=i.charge_date AND i.observed_at>=d.earliest
    ), peer_budget AS MATERIALIZED (
      SELECT billing_account_key,charge_date,sum(total(bytes)) OVER (ORDER BY total(bytes),charge_date DESC,billing_account_key
        ROWS UNBOUNDED PRECEDING) <= ${readBytesLimit} AS fits FROM peer_sizes GROUP BY billing_account_key,charge_date
    ), peer_rows AS (
      SELECT p.connection_id,p.charge_date,p.billing_account_key,p.observed_at,
        CASE WHEN p.bytes<=${receiptBytesLimit} THEN CASE WHEN p.overlay THEN ?9 ELSE saved.charges END END AS charges
      FROM peer_sizes p JOIN peer_budget b ON b.billing_account_key=p.billing_account_key AND b.charge_date=p.charge_date AND b.fits
      LEFT JOIN cloudflare_daily_billing_receipts saved ON saved.connection_id=p.connection_id AND saved.charge_date=p.charge_date AND p.overlay=0
    ), safe_peers AS MATERIALIZED (
      SELECT connection_id,charge_date,billing_account_key,observed_at,CASE WHEN length(CAST(charges AS BLOB))<=${receiptBytesLimit}
        AND json_valid(charges) THEN CASE WHEN json_type(charges)='array' THEN charges END END AS charges FROM peer_rows CROSS JOIN room WHERE room.ok
    )
    SELECT a.id AS connectionId,a.label,r.charge_date AS date,r.observed_at AS observedAt,r.billing_account_key AS account,
      NULL AS rawId,NULL AS lines FROM accounts a LEFT JOIN selected r ON r.connection_id=a.id
    UNION ALL
    SELECT connection_id,NULL,charge_date,observed_at,billing_account_key,dense_rank() OVER (ORDER BY charges),
      (SELECT json_group_array(CASE WHEN line.type='array' THEN line.value || '' END)
        FROM json_each(charges) line) FROM safe_peers`)
    .bind(connectionIds ? JSON.stringify(connectionIds) : null,periodStart.slice(0,10),asOf.slice(0,10),asOf,
      pending?.connectionId ?? null,overlay?.date ?? null,overlay?.observedAt ?? null,overlay?.account ?? null,charges).all<BudgetEvidenceRow>();
  for (const [id,rows] of Map.groupBy(reconcilePeers(results),row=>row.connectionId)) scopes.set(id,assessConnection(rows,now,periodStart,periodEnd));
  return scopes;
}
