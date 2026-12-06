import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { moonshotEmptyDailyBillVersion, verifiedMoonshotBill } from './moonshot-bill-coverage.ts';
import { readMoonshotProductProof } from './moonshot-product-proof.ts';
import { moonshotProductMatchesSql, moonshotProductPayerSql } from './moonshot-product-receipts.ts';

const maxOwnReceipts=512;
const maxProofBytes=64*1024;
const maxEntries=1024;
const latestInstant="'9999-12-31T23:59:59.999Z'";

interface ProductDay {
  date:string;
  observedAt:string;
  products:Array<{id:string;label:string;amount:string}>;
}

type ProofRow=[string,string,string,string];

function snapshotCte(connection:string,payer:string,currency:string,date:string,through:string,inputGuard:string) {
  // Keep the shared receipt query local to this CTE. The surrounding write can have its own pending or candidate CTE.
  return `moonshot_incident_product_snapshot AS MATERIALIZED (
    WITH requested AS MATERIALIZED (
      SELECT m.rowid AS position,m.source_record_key AS source_key,m.observed_at AS stamp,m.reported_date AS day,
        m.charge_period_start AS start,m.charge_period_end AS end,m.reported_cost AS amount
      FROM cost_records m INDEXED BY moonshot_bill_observation
      WHERE m.connection_id=${connection} AND m.metric_id='${moonshotDailyCharge}'
        AND m.mapping_version IN ('moonshot/1','${moonshotEmptyDailyBillVersion}')
        AND m.reported_date BETWEEN date(${date},'-28 days') AND ${date} AND m.observed_at<=${through}
        AND ${inputGuard} LIMIT ${maxOwnReceipts+1}
    ), ${moonshotProductMatchesSql(connection,through,payer,currency)},
    partition_proof AS MATERIALIZED (
      SELECT json_object('connection',${connection},'payer',${payer},'currency',${currency},'date',${date},
        'days',json_group_array(json_array(q.day,q.stamp,q.amount,m.proof) ORDER BY q.day)) AS proof,
        max(q.stamp) AS latest_local
      FROM matched m JOIN requested q ON q.position=m.position
      HAVING sum(length(CAST(m.proof AS BLOB)))<=${maxProofBytes}
        AND sum(json_array_length(m.proof,'$.products'))<=${maxEntries} AND max(q.day=${date})=1
    )
    SELECT proof FROM partition_proof WHERE length(CAST(proof AS BLOB))<=${maxProofBytes}
      AND (SELECT count(*) FROM requested)<=${maxOwnReceipts}
      AND NOT EXISTS (SELECT 1 FROM requested q CROSS JOIN cost_records m ON m.rowid=q.position
        WHERE (m.billing_account_key<>${payer} OR m.billing_currency<>${currency}) AND ${verifiedMoonshotBill('m')})
      AND ${moonshotProductPayerSql(connection,through,payer,currency,'partition_proof.latest_local')}
  )`;
}

// SQL expressions here are supplied by the surrounding statement. Guard writes and delivery against all
// retained evidence, including a correction first observed after the initial read's cutoff.
export function moonshotProductIncidentProofCtes(connectionExpr:string,payerExpr:string,currencyExpr:string,dateExpr:string,proofExpr:string) {
  return snapshotCte(connectionExpr,payerExpr,currencyExpr,dateExpr,latestInstant,
    `(${proofExpr} IS NULL OR length(CAST(${proofExpr} AS BLOB)) BETWEEN 1 AND ${maxProofBytes})`);
}

export function moonshotProductIncidentProofCurrent(proofExpr:string) {
  return `(${proofExpr} IS (SELECT proof FROM moonshot_incident_product_snapshot))`;
}

interface ProductIncidentEvidence {
  proof:string;
  days:ProductDay[];
}

export async function loadMoonshotProductIncidentSnapshot(db:D1Database,connectionId:string,payer:string,currency:string,
  date:string,observedThrough:string,expectedCandidateAt?:string):Promise<{proof:string|null;evidence:ProductIncidentEvidence|null}> {
  const absent={proof:null,evidence:null};
  if (!/^[a-f0-9]{64}$/.test(payer) || !['USD','CNY'].includes(currency) || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date ||
      !Number.isFinite(Date.parse(observedThrough)) || new Date(observedThrough).toISOString()!==observedThrough) return absent;
  const snapshot=snapshotCte('?1','?2','?3','?4','?5','1');
  const row=await db.prepare(`WITH ${snapshot} SELECT proof FROM moonshot_incident_product_snapshot`)
    .bind(connectionId,payer,currency,date,observedThrough).first<{proof:string}>();
  if (!row) return absent;
  const days:ProductDay[]=[];
  // The SQL envelope holds the exact retained text, including all three funding axes. Only the native
  // parser can admit its products. Malformed historical partitions remain gaps in the calculator.
  const envelope:{days:ProofRow[]}=JSON.parse(row.proof);
  for (const [day,observedAt,amount,raw] of envelope.days) {
    const partition=readMoonshotProductProof(raw,amount);
    if (partition) days.push({date:day,observedAt,products:partition.products.map(({id,label,amount})=>({id,label,amount}))});
  }
  const candidate=days.at(-1);
  const valid=candidate?.date===date && (expectedCandidateAt===undefined || candidate.observedAt===expectedCandidateAt);
  return {proof:row.proof,evidence:valid ? {proof:row.proof,days} : null};
}

export async function loadMoonshotProductIncidentEvidence(db:D1Database,connectionId:string,payer:string,currency:string,
  date:string,observedThrough:string,expectedCandidateAt?:string):Promise<ProductIncidentEvidence|null> {
  const snapshot=await loadMoonshotProductIncidentSnapshot(db,connectionId,payer,currency,date,observedThrough,expectedCandidateAt);
  return snapshot.evidence;
}
