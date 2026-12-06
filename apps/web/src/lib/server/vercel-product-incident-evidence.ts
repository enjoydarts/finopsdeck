import { readVercelUsageProductPartition, vercelProductBreakdownMatchCtes, vercelBreakdownPeerLimit } from './vercel-cost-breakdown.ts';
import type { VercelEvidence } from './vercel-cost-evidence.ts';

const limits={bytes:64*1024,groups:1024};
const maxDays=29;
const latestInstant="'9999-12-31T23:59:59.999Z'";

export type VercelScheduledProducts = {
  days:Array<{date:string;observedAt:string;products:Array<{id:string;label:string;amount:string}>}>;
};

// The input identifies the exact comparable local account revisions accepted by the account resolver.
// The caller also guards the account signature, so a newly comparable receipt invalidates the old input.
function productSnapshotCte(connection:string,payer:string,input:string,through:string) {
  const matches=vercelProductBreakdownMatchCtes(input,connection,payer,through);
  // The empty envelope includes the four UTF-8 bytes of its null signature.
  // A single window scan bounds the aggregate without expanding the receipt query twice.
  return `vercel_incident_product_snapshot AS MATERIALIZED (
    WITH ${matches}, capacity AS MATERIALIZED (
      SELECT position,products,sum(length(CAST(products AS BLOB))) OVER () AS bytes,
        sum(json_array_length(products)) OVER () AS entries FROM matched WHERE products IS NOT NULL
    ), retained AS MATERIALIZED (
      SELECT json_group_array(json_array(position,products) ORDER BY position) AS signature FROM capacity
      WHERE bytes<=${limits.bytes} AND entries<=${limits.groups} AND (SELECT count(*) FROM peers)<=${vercelBreakdownPeerLimit}
      HAVING count(*)>0
    ), envelope AS (
      SELECT json_object('connection',${connection},'payer',${payer},'input',json(${input}),'signature',NULL) AS base
      WHERE json_array_length(${input}) BETWEEN 1 AND ${maxDays}
    )
    SELECT CASE WHEN length(CAST(base AS BLOB))+length(CAST(signature AS BLOB))-4<=${limits.bytes}
      THEN json_set(base,'$.signature',json(signature)) ELSE base END AS proof
    FROM envelope LEFT JOIN retained ON 1
  )`;
}

// Only trusted SQL expressions enter the CTE. Include revisions observed after the assessment clock.
export function vercelProductIncidentProofCtes(connectionExpr:string,payerExpr:string,proofExpr:string) {
  const input=`CASE WHEN length(CAST(${proofExpr} AS BLOB)) BETWEEN 1 AND ${limits.bytes}
    THEN json_extract(${proofExpr},'$.input') END`;
  return productSnapshotCte(connectionExpr,payerExpr,input,latestInstant);
}

export function vercelProductIncidentProofCurrent(proofExpr:string) {
  return `(${proofExpr}=(SELECT proof FROM vercel_incident_product_snapshot))`;
}

export async function loadVercelScheduledProducts(db:D1Database,connectionId:string,payer:string,date:string,through:string,
  evidence:VercelEvidence):Promise<{productProof:string;products:VercelScheduledProducts}> {
  const rows=evidence.rows.filter(row=>evidence.chargeKinds?.get(row.date)==='usage' && !row.amount.startsWith('-'));
  const input=rows.map(r=>[r.sourceRecordKey,r.observedAt,r.chargeStart,r.chargeEnd,r.amount]);
  const snapshot=productSnapshotCte('?1','?2','?3','?4');
  const result=await db.prepare(`WITH ${snapshot} SELECT proof FROM vercel_incident_product_snapshot`)
    .bind(connectionId,payer,JSON.stringify(input),through).first<{proof:string}>();
  if (!result) throw new Error('invalid_vercel_product_window');
  const {signature}:{signature:Array<[number,string]>|null}=JSON.parse(result.proof);
  const days:VercelScheduledProducts['days']=[];
  for (const [position,raw] of signature ?? []) {
    const row=rows[position]!;
    const partition=readVercelUsageProductPartition(raw,row.amount);
    if (partition) days.push({date:row.date,observedAt:row.observedAt,products:partition.map(({id,label,amount})=>({
      id:'sku/'+encodeURIComponent(id),label,amount
    }))});
  }
  return {productProof:result.proof,products:{days:days.at(-1)?.date===date ? days : []}};
}
