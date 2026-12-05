import { evaluateDailyCostAnomaly, type DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { loadAimlapiAnomalyEvidence } from './aimlapi-cost-evidence.ts';
import { assessAimlapiModelAnomalies, type AimlapiModelAnomalyAssessment } from './aimlapi-model-anomaly-assessment.ts';
import { aimlapiWalletTransactionsSourceRef } from './aimlapi-wallet-receipts.ts';
import { defaultCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { shiftForecastDate } from './forecast-sample-model.ts';
import { historyDate, latestHistoryDate } from './history.ts';

export interface AimlapiCostAnomalySeries {
  receiptState:'comparable'|'unverified'|'missing';
  observedAt:string|null;
  assessment:DailyCostAnomaly;
  modelAnomalies:AimlapiModelAnomalyAssessment;
}

export interface AimlapiCostAnomalyReport {
  provider:'aimlapi';
  date:string;
  sourceRef:string;
  state:'no_connection'|'ambiguous_scope'|'assessed';
  connection:{id:string;label:string}|null;
  series:AimlapiCostAnomalySeries[];
}

const lookbackDays=28;

export function aimlapiAnomalyEarliestDate(now:Date):string {
  const today=now.toISOString().slice(0,10);
  const thisMonth=today.slice(0,7)+'-01';
  const previousMonth=shiftForecastDate(thisMonth,-1).slice(0,7)+'-01';
  const oldestBaseline=shiftForecastDate(today,-(lookbackDays+1));
  return previousMonth<oldestBaseline ? previousMonth : oldestBaseline;
}

export function aimlapiCostAnomalyDate(value:unknown,now:Date):string|null {
  const latest=latestHistoryDate('aimlapi',now.getTime());
  const date=value===undefined ? latest : value;
  return historyDate(date) && date>=aimlapiAnomalyEarliestDate(now) && date<=latest ? date : null;
}

export async function loadAimlapiCostAnomalies(db:D1Database,now=new Date(),
  {connectionId,date:requested}:{connectionId?:string;date?:string}={}):Promise<AimlapiCostAnomalyReport> {
  const date=aimlapiCostAnomalyDate(requested,now);
  if (date===null) throw new RangeError('invalid_date');
  // Daily receipts now cover two preceding UTC months, including a baseline before the picker range.
  const start=shiftForecastDate(date,-lookbackDays);
  const {scope,days,modelsTooMany,candidateUnverified}=await loadAimlapiAnomalyEvidence(db,connectionId,start,shiftForecastDate(date,1),now.toISOString());
  const meta={provider:'aimlapi' as const,date,sourceRef:aimlapiWalletTransactionsSourceRef};
  if (scope.id===null || scope.label===null) {
    return {...meta,state:scope.accounts>1 ? 'ambiguous_scope' : 'no_connection',connection:null,series:[]};
  }
  const candidate=days.find(day=>day.date===date);
  const thresholds={
    minimumAbsoluteIncrease:scope.minimumAbsoluteIncrease??defaultCostAnomalyThresholds.minimumAbsoluteIncrease,
    minimumRelativeIncreaseBps:scope.minimumRelativeIncreaseBps??defaultCostAnomalyThresholds.minimumRelativeIncreaseBps
  };
  const assessment=evaluateDailyCostAnomaly({date,currency:'USD',samples:days,...thresholds});
  return {...meta,state:'assessed',connection:{id:scope.id,label:scope.label},series:[{
    receiptState:candidate ? 'comparable' : candidateUnverified ? 'unverified' : 'missing',
    observedAt:candidate?.observedAt??null,assessment,
    modelAnomalies:modelsTooMany && candidate?.resources?.length ? {state:'too_many'} : assessAimlapiModelAnomalies(date,thresholds,days)
  }]};
}
