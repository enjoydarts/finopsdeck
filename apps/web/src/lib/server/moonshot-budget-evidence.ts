import { moonshotDailyPeriod, moonshotReportingDay } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { previousUtcMonth, utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { connectionLimit } from './connection-limit.ts';
import { moonshotEmptyDailyBillVersion, uncontradictedMoonshotBill, verifiedMoonshotBill } from './moonshot-bill-coverage.ts';

const day=86_400_000;
const shanghaiOffset=8*3_600_000;
const ownLimit=512;
const peerLimit=connectionLimit;
const versions=`('moonshot/1','${moonshotEmptyDailyBillVersion}')`;
type Currency='USD'|'CNY';

function shanghaiDate(instant:number) {
  return new Date(instant+shanghaiOffset).toISOString().slice(0,10);
}

function monthWindow(now:Date, previous:boolean) {
  const local=shanghaiDate(now.getTime());
  const current=utcCalendarMonth(local);
  const month=previous ? previousUtcMonth(local) : current;
  const start=moonshotReportingDay(month.periodStart.slice(0,10)).periodStart;
  const end=moonshotReportingDay(month.periodEnd.slice(0,10)).periodStart;
  const released=moonshotDailyPeriod(now.toISOString());
  const through=released.periodEnd<start ? start : released.periodEnd>end ? end : released.periodEnd;
  const nextRelease=Date.parse(moonshotReportingDay(released.reportedDate).readyAt)+day;
  const nextRollover=Date.parse(current.periodEnd)-shanghaiOffset;
  return {periodStart:start,periodEnd:end,through,validUntil:new Date(Math.min(nextRelease,nextRollover)).toISOString()};
}

export function moonshotBudgetMonth(now:Date) { return monthWindow(now,false); }
export function previousMoonshotBudgetMonth(now:Date) { return monthWindow(now,true); }

export interface MoonshotBudgetScope {
  connectionId:string; label:string; paused:boolean; available:boolean; payer:string|null; currency:Currency|null;
  periodStart:string; periodEnd:string; through:string; validUntil:string; latestReceiptAt:string|null; proof:string;
  assessment:{amount:string;observedAt:string;lastDay:{periodStart:string;periodEnd:string;amount:string}}|null;
}

function identitySnapshot(alias:'p'|'w') {
  const payer=alias+'.billing_account_key';
  const at=alias+'.observed_at';
  return `CASE WHEN ${alias}.connection_id IS NULL THEN NULL
    WHEN typeof(${payer})='text' AND octet_length(${payer})=64 AND length(${payer})=64
      AND ${payer} NOT GLOB '*[^0-9a-f]*' AND ${alias}.currency IN ('USD','CNY')
      AND ${at}=strftime('%Y-%m-%dT%H:%M:%fZ',${at},'+0 days')
    THEN json_array(${payer},${alias}.currency${alias==='w' ? ','+at : ''}) ELSE 0 END`;
}

// Each credential owns its own dated bill. Other credentials can veto it, but never supply missing days.
// Bound both the local range and the indexed peer revision probes before running the native validators.
function snapshotCtes(connection:string,window:string,asOf:string) {
  return `moonshot_budget_account AS MATERIALIZED (
      SELECT c.id,c.label,c.status='paused' AS paused,
        CASE WHEN c.collection_sources IS NULL THEN 0
          WHEN octet_length(c.collection_sources)>65536 OR NOT json_valid(c.collection_sources) THEN 1
          ELSE EXISTS (SELECT 1 FROM json_each(c.collection_sources) s WHERE s.type='object' AND
            (s.value->>'$.id'='moonshot-inference-balance' OR
            (s.value->>'$.id' IN ('moonshot-admin-organization','moonshot-admin-daily-bills') AND
              (s.value->>'$.status'='unavailable' OR s.value->>'$.error' IS NOT NULL OR s.value->>'$.restriction' IS NOT NULL)))) END AS blocked
      FROM connections c WHERE c.id=${connection} AND c.provider_id='moonshot'
    ), moonshot_budget_inputs AS MATERIALIZED (
      SELECT m.rowid AS receipt FROM cost_records m INDEXED BY moonshot_bill_observation
      WHERE m.connection_id=${connection} AND m.metric_id='${moonshotDailyCharge}' AND m.mapping_version IN ${versions}
        AND m.reported_date>=json_extract(${window},'$.floor') AND m.reported_date<json_extract(${window},'$.end')
      LIMIT ${ownLimit+1}
    ), moonshot_budget_rows AS MATERIALIZED (
      SELECT m.reported_date AS date,m.billing_account_key AS payer,m.billing_currency AS currency,
        m.reported_cost AS amount,m.observed_at AS observed,max(m.reported_date) OVER () AS lastDate,
        CASE WHEN m.reported_cost IS NULL THEN 0
          WHEN (SELECT count(*) FROM (
            SELECT 1 FROM cost_records peer INDEXED BY moonshot_bill_peer_revision
            WHERE peer.metric_id='${moonshotDailyCharge}' AND peer.mapping_version IN ${versions}
              AND peer.source_record_key=m.source_record_key AND peer.observed_at>=m.observed_at AND peer.observed_at<=${asOf}
            LIMIT ${peerLimit+1}
          ))>${peerLimit} THEN -1
          ELSE ${uncontradictedMoonshotBill('m',asOf,true)} END AS active
      FROM moonshot_budget_inputs i CROSS JOIN cost_records m ON m.rowid=i.receipt
      WHERE (SELECT count(*) FROM moonshot_budget_inputs)<=${ownLimit} AND m.observed_at<=${asOf} AND ${verifiedMoonshotBill('m')}
    ), moonshot_budget_snapshot AS MATERIALIZED (
      SELECT a.id,a.label,a.paused,json_object('overflow',(SELECT count(*) FROM moonshot_budget_inputs)>${ownLimit},'blocked',a.blocked,
        'issued',${identitySnapshot('p')},
        'wallet',${identitySnapshot('w')},
        'bills',(SELECT json_group_array(json_array(date,payer,currency,amount,observed,active) ORDER BY date,payer,currency) FROM moonshot_budget_rows
          WHERE date>=min(json_extract(${window},'$.start'),lastDate))
      ) AS signature
      FROM moonshot_budget_account a
      LEFT JOIN moonshot_forecast_payers p ON p.connection_id=a.id AND p.observed_at<=${asOf}
      LEFT JOIN moonshot_wallet_receipts w ON w.connection_id=a.id AND w.observed_at<=${asOf} AND p.connection_id IS NULL
    )`;
}

export function moonshotBudgetProofCtes(connection:string,proof:string) {
  // The write sees corrections that arrived after the read, even when their received time is newer.
  return snapshotCtes(connection,proof,"'9999-12-31T23:59:59.999Z'");
}

export function moonshotBudgetProofCurrent(proof:string) {
  return `EXISTS (SELECT 1 FROM moonshot_budget_snapshot s WHERE s.id=json_extract(${proof},'$.connectionId')
    AND s.signature=json_extract(${proof},'$.signature'))`;
}

type Bill=[date:string,payer:string,currency:Currency,amount:string|null,observedAt:string,active:number];
interface Signature {
  overflow:number; blocked:number; issued:[string,Currency]|0|null; wallet:[string,Currency,string]|0|null; bills:Bill[];
}
type Snapshot={id:string;label:string;paused:number;signature:string|null};

export async function loadMoonshotBudgetEvidence(db:D1Database,now:Date,connectionIds?:readonly string[],closedPeriodStart?:string):
Promise<Map<string,MoonshotBudgetScope>> {
  const scopes=new Map<string,MoonshotBudgetScope>();
  const month=closedPeriodStart===undefined ? moonshotBudgetMonth(now) : previousMoonshotBudgetMonth(now);
  if (closedPeriodStart!==undefined && closedPeriodStart!==month.periodStart) return scopes;
  if (connectionIds && (!connectionIds.length || connectionIds.length>connectionLimit)) return scopes;
  const ids=connectionIds ? [...new Set(connectionIds)] :
    (await db.prepare(`SELECT id FROM connections WHERE provider_id=?1 ORDER BY id LIMIT ${connectionLimit+1}`)
      .bind('moonshot').all<{id:string}>()).results.map(row=>row.id);
  if (!ids.length || ids.length>connectionLimit) return scopes;
  const start=shanghaiDate(Date.parse(month.periodStart));
  const end=shanghaiDate(Date.parse(month.through));
  // At month rollover a recent dated organization bill may establish capability while the new month has no published date.
  const floor=shanghaiDate(Date.parse(month.through)-31*day);
  const window={start,end,floor};
  const bulk=!connectionIds || ids.length>1;
  const signature=bulk ? `CASE WHEN octet_length(signature)<=${Math.floor(2*1024*1024/ids.length)-512} THEN signature END` : 'signature';
  const query=db.prepare(`WITH ${snapshotCtes('?1','?2','?3')} SELECT id,label,paused,${signature} AS signature FROM moonshot_budget_snapshot`);
  const statements=ids.map(id=>query.bind(id,JSON.stringify(window),now.toISOString()));
  // Keep batch responses small even when the settings view spans all connected accounts.
  for (let offset=0;offset<statements.length;offset+=32) {
    const chunk=statements.slice(offset,offset+32);
    const results=chunk.length===1 ? [await chunk[0]!.all<Snapshot>()] : await db.batch<Snapshot>(chunk);
    for (const result of results) {
      const row=result.results[0];
      if (!row) continue;
      const scope:MoonshotBudgetScope={connectionId:row.id,label:row.label,paused:!!row.paused,...month,
        proof:bulk || row.signature===null ? '' : JSON.stringify({connectionId:row.id,...window,signature:row.signature}),
        available:false,payer:null,currency:null,latestReceiptAt:null,assessment:null};
      scopes.set(row.id,scope);
      if (row.signature===null) continue;
      const {bills,issued,wallet,blocked,overflow}=JSON.parse(row.signature) as Signature;
      if (issued===0 || wallet===0) continue;
      if (issued) [scope.payer,scope.currency]=issued;
      if (!bills.length || blocked || overflow) continue;
      const [,payer,currency]=bills[0]!;
      if (bills.some(bill=>bill[1]!==payer || bill[2]!==currency || bill[5]<0) ||
          issued && (issued[0]!==payer || issued[1]!==currency)) continue;
      const latest=bills.reduce((at,bill)=>bill[4]>at ? bill[4] : at,'');
      if (wallet && wallet[2]>=latest && (wallet[0]!==payer || wallet[1]!==currency)) {
        [scope.payer,scope.currency]=wallet;
        continue;
      }
      scope.payer=payer; scope.currency=currency;
      const active=bills.filter((bill):bill is Bill & {3:string}=>bill[3]!==null && !!bill[5]);
      if (!active.length) continue;
      scope.available=true;
      scope.latestReceiptAt=active.reduce((at,bill)=>bill[4]>at ? bill[4] : at,'');
      const requiredDays=(Date.parse(month.through)-Date.parse(month.periodStart))/day;
      if (closedPeriodStart!==undefined && month.through!==month.periodEnd ||
          active.length!==requiredDays || active[0]![0]!==start) continue;
      const last=active[active.length-1]!;
      const {periodStart,periodEnd}=moonshotReportingDay(last[0]);
      scope.assessment={amount:active.reduce((sum,bill)=>addDecimal(sum,bill[3]),'0'),observedAt:scope.latestReceiptAt,
        lastDay:{periodStart,periodEnd,amount:last[3]}};
    }
  }
  return scopes;
}
