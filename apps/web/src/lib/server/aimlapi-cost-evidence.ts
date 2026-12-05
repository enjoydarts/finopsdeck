import type { CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { modelId } from '../../../../../packages/providers/aimlapi/data.ts';
import { aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { aimlapiChargeLedger, aimlapiEvidenceCtes } from './aimlapi-cost-forecast.ts';
import type { DailyCostEvidenceReport, DailyCostReading } from './daily-cost-evidence.ts';

type ModelCoverage='complete'|'unavailable'|'too_many';
export type AimlapiCostEvidence = DailyCostEvidenceReport & {modelCoverage?:ModelCoverage};

export const maximumModelBytes=64*1024;
export const maximumModelTuples=1024;
const dollars=/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;
export const validAimlapiAmount=(value:unknown):value is string=>typeof value==='string' && value.length<=228 && dollars.exec(value)?.[0]===value;

function evidenceDates(windows:readonly CostChangeWindows['current'][]) {
  const dates:string[]=[];
  for (const {start,end} of windows) {
    const until=Date.parse(end);
    for (let time=Date.parse(start);time<until;time+=86_400_000) {
      if (dates.length===62) throw new RangeError('Invalid cost comparison windows');
      dates.push(new Date(time).toISOString().slice(0,10));
    }
  }
  return dates;
}

export function modelResources(text:string|unknown[],amount:string):DailyCostReading['resources'] {
  try {
    const entries:unknown=typeof text==='string' ? JSON.parse(text) : text;
    if (!Array.isArray(entries) || entries.length>128) return;
    const resources=[];
    let previous='',sum='0';
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length!==2) return;
      const [id,charge]=entry;
      if (typeof id!=='string' || !id.startsWith('model/') || id.length>606 || id<=previous || !validAimlapiAmount(charge)) return;
      const label=decodeURIComponent(id.slice(6));
      if (/[\r\n\u2028\u2029]/u.test(label) || 'model/'+modelId(label)!==id) return;
      resources.push({id,label,amount:charge});
      previous=id;
      sum=addDecimal(sum,charge);
    }
    if (!subtractDecimal(amount,sum).startsWith('-')) return resources;
  } catch { /* An invalid stored ID or breakdown leaves the account amount usable. */ }
}

// The day receipt owns the optional breakdown. A peer can contradict it only if
// its own receipt and ledger confirm the same payer, day, time and account amount.
export const verifiedModelCharges=(asOf:string)=>`CASE WHEN typeof(p.model_charges)='text' AND length(CAST(p.model_charges AS BLOB))<=16384
  AND json_valid(p.model_charges) AND NOT EXISTS (
    SELECT 1 FROM aimlapi_model_cost_days q JOIN connections owner ON owner.id=q.connection_id AND owner.generation=q.generation
      AND owner.provider_id='aimlapi'
    JOIN cost_records peer ON peer.connection_id=q.connection_id AND peer.source_record_key=json_array('${aimlapiWalletCharge}',w.payer,d.date)
      AND peer.billing_account_key=w.payer AND peer.reported_date=d.date AND peer.observed_at=q.observed_at AND peer.reported_cost=q.amount
    WHERE q.billing_account_key=w.payer AND q.posting_date=d.date AND q.connection_id<>w.id
      AND q.observed_at BETWEEN p.observed_at AND ${asOf} AND q.amount=p.amount AND q.model_charges<>p.model_charges
      AND ${aimlapiChargeLedger('peer')})
  THEN p.model_charges END`;

// Window aggregates keep the entire detail budget local to the same D1 snapshot.
const modelBudgetExceeded=`sum(length(CAST(e.charges AS BLOB))) OVER ()>${maximumModelBytes}
    OR sum(json_array_length(e.charges)) OVER ()>${maximumModelTuples}`;
const modelResult=`,CASE WHEN count(e.charges) OVER ()<>json_array_length(?2) THEN NULL
  WHEN ${modelBudgetExceeded} THEN 'too_many'
  ELSE e.charges END AS charges`;

interface EvidenceRow {
  accounts:number; id:string|null; label:string|null; payer:string|null;
  date:string|null; amount:string|null; observedAt:string|null; chargeEnd:string|null;
  charges?:string|null;
}

async function readAimlapiCostEvidence(db:D1Database,dates:string[],asOf:string,
  connectionId?:string,includeModels=false):Promise<AimlapiCostEvidence> {
  const ctes=aimlapiEvidenceCtes(connectionId!==undefined,false,'?3',{dateList:'?2',asOf:'?3',modelCharges:includeModels ? verifiedModelCharges('?3') : undefined});
  const {results}=await db.prepare(`WITH ${ctes}
    SELECT scope.n AS accounts,c.id,c.label,w.payer,e.date,e.observedAt,e.amount,d.chargeEnd
      ${includeModels ? modelResult : ''}
    FROM scope LEFT JOIN accounts c ON scope.n=1 LEFT JOIN wallet w ON w.id=c.id
    LEFT JOIN evidence e ON 1 LEFT JOIN days d ON d.date=e.date
    ORDER BY e.date`).bind(connectionId??null,JSON.stringify(dates),asOf).all<EvidenceRow>();
  const scope=results[0]!;
  if (scope.accounts!==1 || scope.id===null || scope.label===null) {
    return {state:scope.accounts>1 ? 'ambiguous_scope' : 'no_connection',connection:null,rows:[],currencies:[],
      ...(includeModels && {modelCoverage:'unavailable'})};
  }
  let modelCoverage:ModelCoverage|undefined=includeModels ? (scope.charges==='too_many' ? 'too_many' : 'complete') : undefined;
  const rows:DailyCostReading[]=[];
  const resources:NonNullable<DailyCostReading['resources']>[]=[];
  for (const {date,chargeEnd,observedAt,amount,charges} of results) {
    if (!date || !chargeEnd || !observedAt || !validAimlapiAmount(amount)) continue;
    rows.push({date,currency:'USD',amount,observedAt,chargeEnd,chargeStart:date+'T00:00:00.000Z',
      sourceRecordKey:JSON.stringify([aimlapiWalletCharge,scope.payer,date]),projects:[]});
    if (modelCoverage==='complete') {
      const parts=charges ? modelResources(charges,amount) : undefined;
      if (parts) resources.push(parts);
      else modelCoverage='unavailable';
    }
  }
  if (modelCoverage==='complete') {
    if (rows.length===dates.length) rows.forEach((row,i)=>{row.resources=resources[i]!;});
    else modelCoverage='unavailable';
  }
  return {state:'ready',connection:{id:scope.id,label:scope.label},currencies:['USD'],rows,...(modelCoverage && {modelCoverage})};
}

export async function loadAimlapiCostEvidence(db:D1Database,windows:CostChangeWindows,asOf:string,connectionId?:string,includeModels=false) {
  return readAimlapiCostEvidence(db,evidenceDates([windows.previous,windows.current]),asOf,connectionId,includeModels);
}

export async function loadAimlapiPostedCostEvidence(db:D1Database,start:string,end:string,asOf:string) {
  return readAimlapiCostEvidence(db,evidenceDates([{start,end}]),asOf);
}

type AnomalyEvidenceRow = Pick<EvidenceRow,'accounts'|'id'|'label'|'date'|'amount'|'observedAt'|'charges'> & {
  candidateUnverified:number|null; minimumAbsoluteIncrease:string|null; minimumRelativeIncreaseBps:number|null;
};

export async function loadAimlapiAnomalyEvidence(db:D1Database,id:string|undefined,start:string,end:string,asOf:string) {
  const ctes=aimlapiEvidenceCtes(id!==undefined,false,'?4',{modelCharges:verifiedModelCharges('?4')});
  const {results}=await db.prepare(`WITH RECURSIVE ${ctes}
    SELECT scope.n AS accounts,c.id,c.label,d.date,e.amount,e.observedAt,
      t.minimum_absolute_increase AS minimumAbsoluteIncrease,t.minimum_relative_increase_bps AS minimumRelativeIncreaseBps,
      CASE WHEN d.date=date(?3,'-1 day') THEN (w.payer IS NULL
        OR EXISTS (SELECT 1 FROM aimlapi_model_cost_days own WHERE own.connection_id=c.id AND own.billing_account_key=w.payer
          AND own.posting_date=d.date AND own.observed_at<=?4)
        OR EXISTS (SELECT 1 FROM cost_records own WHERE own.connection_id=c.id AND own.source_record_key=json_array('${aimlapiWalletCharge}',w.payer,d.date)
          AND own.observed_at<=?4))
      END AS candidateUnverified,
      CASE WHEN d.date<>date(?3,'-1 day') AND (${modelBudgetExceeded}) THEN 'too_many' ELSE e.charges END AS charges
    FROM scope LEFT JOIN accounts c ON scope.n=1 LEFT JOIN wallet w ON w.id=c.id
      LEFT JOIN days d ON c.id IS NOT NULL LEFT JOIN evidence e ON e.date=d.date
      LEFT JOIN cost_anomaly_thresholds t ON t.currency='USD' AND c.id IS NOT NULL ORDER BY d.date`)
    .bind(id??null,start,end,asOf).all<AnomalyEvidenceRow>();
  // Withhold oversized history while retaining the selected day's independently bounded breakdown.
  const modelsTooMany=results.some(({charges})=>charges==='too_many');
  const days=results.flatMap(({date,observedAt,amount,charges})=> date!==null && observedAt!==null && validAimlapiAmount(amount)
    ? [{date,observedAt,amount,resources:charges && charges!=='too_many' ? modelResources(charges,amount) : undefined}] : []);
  return {scope:results[0]!,days,modelsTooMany,candidateUnverified:results.at(-1)?.candidateUnverified===1};
}
