import type { CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { modelId } from '../../../../../packages/providers/aimlapi/data.ts';
import { aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { aimlapiChargeLedger, aimlapiEvidenceCtes } from './aimlapi-cost-forecast.ts';
import { evidenceWindowCurrencies, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import { projectRulesAt, uniqueAimlapiProjectCharge } from './project-history.ts';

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
  charges?:string|null; rules?:string;
  witnessedDate?:string|null; witnessed?:number; payerConflict?:number;
}

async function readAimlapiCostEvidence(db:D1Database,dates:string[],asOf:string,{
  connectionId,includeModels=false,projectId,currentStart
}: {connectionId?:string;includeModels?:boolean;projectId?:string;currentStart?:string}={}):Promise<AimlapiCostEvidence> {
  const ctes=aimlapiEvidenceCtes(connectionId!==undefined,false,'?3',{dateList:'?2',asOf:'?3',modelCharges:includeModels ? verifiedModelCharges('?3') : undefined});
  const cutoff="strftime('%Y-%m-%dT%H:%M:%fZ',d.chargeEnd,'-0.001 seconds')";
  // Scan the selected connection's history once, then evaluate only rules that intersect the verified date window.
  const projectCtes=projectId===undefined ? '' : `,project_window AS (
    SELECT min(${cutoff}) AS firstCutoff,max(${cutoff}) AS lastCutoff FROM evidence e JOIN days d ON d.date=e.date
  ), selected_project_rules AS MATERIALIZED (
    SELECT h.connection_id,h.project_id,h.project_name,h.weight_bps,h.effective_from,h.effective_until
    FROM project_window p CROSS JOIN project_allocation_history h
    WHERE h.connection_id=?1 AND h.project_id=?4 AND h.effective_from<=p.lastCutoff
      AND (h.effective_until IS NULL OR h.effective_until>p.firstCutoff)
  )`;
  const rules=projectId===undefined ? '' : `,CASE WHEN e.date IS NOT NULL AND ${uniqueAimlapiProjectCharge(
    'c.id',"d.date||'T00:00:00.000Z'",'d.chargeEnd',`json_array('${aimlapiWalletCharge}',w.payer,d.date)`
  )} THEN ${projectRulesAt('c.id',cutoff,2,'?4','selected_project_rules')}
    ELSE '[]' END AS rules`;
  // A posting is witnessed by both saved sources even if a peer vetoes its amount.
  // Independently confirm a different payer's posting only on requested charge days.
  const posted=(samePayer:boolean)=>`EXISTS (
    SELECT 1 FROM aimlapi_model_cost_days p
    JOIN cost_records m ON m.connection_id=p.connection_id
      AND m.source_record_key=json_array('${aimlapiWalletCharge}',p.billing_account_key,d.date)
    WHERE p.connection_id=w.id AND p.generation=w.generation AND p.posting_date=d.date
      AND p.billing_account_key${samePayer ? '=' : '<>'}w.payer AND p.observed_at<=?3
      AND m.billing_account_key=p.billing_account_key AND m.reported_date=d.date
      AND m.observed_at=p.observed_at AND m.reported_cost=p.amount
      AND ${aimlapiChargeLedger('m','p.billing_account_key')})`;
  const jointFields=currentStart === undefined ? '' :
    `,d.date AS witnessedDate,${posted(true)} AS witnessed,${posted(false)} AS payerConflict`;
  const {results}=await db.prepare(`WITH ${ctes}${projectCtes}
    SELECT scope.n AS accounts,c.id,c.label,w.payer,e.date,e.observedAt,e.amount,d.chargeEnd
      ${includeModels ? modelResult : ''}${rules}${jointFields}
    FROM scope LEFT JOIN accounts c ON scope.n=1 LEFT JOIN wallet w ON w.id=c.id
    ${currentStart === undefined ? 'LEFT JOIN evidence e ON 1 LEFT JOIN days d ON d.date=e.date' :
      'LEFT JOIN days d ON w.id IS NOT NULL LEFT JOIN evidence e ON e.date=d.date'}
    ORDER BY e.date`).bind(connectionId??null,JSON.stringify(dates),asOf,...(projectId===undefined ? [] : [projectId])).all<EvidenceRow>();
  const scope=results[0]!;
  if (scope.accounts!==1 || scope.id===null || scope.label===null) {
    return {state:scope.accounts>1 ? 'ambiguous_scope' : 'no_connection',connection:null,rows:[],currencies:[],
      ...(includeModels && {modelCoverage:'unavailable'})};
  }
  const connection={id:scope.id,label:scope.label};
  if (results.some(row=>row.payerConflict)) return {state:'ambiguous_scope',connection,rows:[],currencies:[]};
  let modelCoverage:ModelCoverage|undefined=includeModels ? (scope.charges==='too_many' ? 'too_many' : 'complete') : undefined;
  const rows:DailyCostReading[]=[];
  const resources:NonNullable<DailyCostReading['resources']>[]=[];
  for (const {date,chargeEnd,observedAt,amount,charges,rules} of results) {
    if (!date || !chargeEnd || !observedAt || !validAimlapiAmount(amount)) continue;
    const projects:DailyCostReading['projects']=rules===undefined ? [] : JSON.parse(rules);
    rows.push({date,currency:'USD',amount,observedAt,chargeEnd,chargeStart:date+'T00:00:00.000Z',
      sourceRecordKey:JSON.stringify([aimlapiWalletCharge,scope.payer,date]),projects});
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
  return {state:'ready',connection,currencies:['USD'],rows,
    ...evidenceWindowCurrencies(currentStart,results.filter(row=>row.witnessed)
      .map(row=>({date:row.witnessedDate ?? null,currency:'USD'})),{implicitCurrentCurrency:scope.payer ? 'USD' : undefined}),
    ...(modelCoverage && {modelCoverage})};
}

export async function loadAimlapiCostEvidence(db:D1Database,windows:CostChangeWindows,asOf:string,connectionId?:string,includeModels=false,
  {currentStart}:{currentStart?:string}={}) {
  return readAimlapiCostEvidence(db,evidenceDates([windows.previous,windows.current]),asOf,{connectionId,includeModels,currentStart});
}

export async function loadAimlapiPostedCostEvidence(db:D1Database,start:string,end:string,asOf:string,
  scope?:{connectionId:string;projectId?:string}) {
  return readAimlapiCostEvidence(db,evidenceDates([{start,end}]),asOf,scope);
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
