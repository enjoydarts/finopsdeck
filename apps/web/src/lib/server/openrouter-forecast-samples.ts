import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { previousUtcDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import {
  issuedForecastWindow, issuedForecastWrite, makeIssuedForecastSample
} from './issued-forecast-samples.ts';
import {
  isOpenRouterLedgerAmount, openRouterActivityMetric, openRouterDayJoins,
  openRouterMatchedAmount
} from './openrouter-activity-evidence.ts';

interface ActivityDay {
  accountCount: number;
  id: string|null;
  label: string|null;
  generation: number|null;
  date: string|null;
  chargeEnd: string|null;
  observedAt: string|null;
  withdrawnAt: string|null;
  amount: string|null;
}

const currency = 'USD';
const daysInWindow = (start:string,end:string) => `days(date) AS (SELECT ${start} WHERE ${start}<${end}
  UNION ALL SELECT date(date,'+1 day') FROM days WHERE date(date,'+1 day')<${end} LIMIT 31)`;

export async function loadOpenRouterForecastEvidence(db:D1Database,start:string,end:string,asOf:string,
  connectionId?:string,forCapture=false) {
  const accountFilter = connectionId === undefined ? '?1 IS NULL' : 'id=?1';
  const {results} = await db.prepare(`WITH RECURSIVE accounts AS (
      SELECT id,label,generation FROM connections WHERE provider_id='openrouter' AND ${accountFilter} LIMIT 2
    ), scope AS (SELECT count(*) AS accountCount,min(id) AS id FROM accounts), ${daysInWindow('?2','?3')}
    SELECT s.accountCount,a.id,a.label,a.generation,d.date,date(d.date,'+1 day') || 'T00:00:00.000Z' AS chargeEnd,
      CASE WHEN length(CAST(r.observed_at AS BLOB))=24 THEN r.observed_at END AS observedAt,
      CASE WHEN length(CAST(w.observed_at AS BLOB))=24 THEN w.observed_at END AS withdrawnAt,
      CASE WHEN length(CAST(m.reported_cost AS BLOB))<=228 THEN ${openRouterMatchedAmount('d.date')} END AS amount
    FROM scope s LEFT JOIN accounts a ON s.accountCount=1 AND a.id=s.id
    LEFT JOIN days d ON s.accountCount=1
    ${openRouterDayJoins('a.id','d.date',forCapture ? undefined : '?4')}
    ORDER BY d.date`).bind(connectionId ?? null,start,end,...(forCapture ? [] : [asOf])).all<ActivityDay>();
  const scope = results[0]!;
  const connection = scope.accountCount === 1 && scope.id !== null && scope.label !== null && scope.generation !== null
    ? {id:scope.id,label:scope.label,generation:scope.generation} : null;
  return {accountCount:scope.accountCount,connection,days:results.flatMap(row => {
    const {date,chargeEnd,observedAt,withdrawnAt,amount} = row;
    if (date === null || chargeEnd === null) return [];
    const eligible = observedAt !== null && chargeEnd <= observedAt && observedAt <= asOf &&
      amount !== null && isOpenRouterLedgerAmount(amount,observedAt);
    return [{date,chargeEnd,observedAt,withdrawnAt,amount:eligible ? amount : null,currency}];
  })};
}

export function openRouterForecastScopeKey(connectionId:string,generation:number) {
  // Activity has no upstream payer ID. This key binds the sample to one connection generation.
  return accountKey('openrouter',JSON.stringify(['forecast-connection',connectionId,generation]));
}

type ForecastJob = {connectionId:string;generation:number;observedAt:string;historyDate?:string};

export async function captureOpenRouterForecast(db:D1Database,job:ForecastJob,page:CollectionPage,
  records:readonly CostRecord[],clock?:()=>string) {
  if (job.historyDate !== undefined || page.error || page.nextCursor ||
      !['credits','activity'].every(id=>page.sources?.some(source=>source.id===id && source.status==='available' && !source.error))) return;

  const asOf = clock?.() ?? new Date().toISOString();
  if (!isOpenRouterLedgerAmount('0',asOf) || !isOpenRouterLedgerAmount('0',job.observedAt)) return;
  const now = new Date(asOf);
  const {date,periodStart,opensAt} = issuedForecastWindow('openrouter',now);
  const closed = previousUtcDay(asOf);
  const closedDate = closed.periodStart.slice(0,10);
  if (Number(date.slice(8)) <= 3 || job.observedAt < opensAt || job.observedAt > asOf ||
      page.openRouterActivityDate !== closedDate) return;

  const record = records.find(row=>row.connectionId===job.connectionId &&
    row.sourceRecordKey===JSON.stringify([openRouterActivityMetric,'account',currency,closed.periodStart,closed.periodEnd]));
  if (!record || record.observedAt !== job.observedAt) return;

  const existing = await db.prepare(`SELECT 1 FROM issued_forecast_samples WHERE connection_id=? AND forecast_date=? AND currency='USD'`)
    .bind(job.connectionId,date).first();
  if (existing) return;
  const {connection,days} = await loadOpenRouterForecastEvidence(db,periodStart,date,asOf,job.connectionId,true);
  const last = days.at(-1);
  if (connection?.generation !== job.generation || last?.date !== closedDate || last.observedAt !== job.observedAt ||
      last.amount === null || last.amount !== record.reportedCost) return;
  const comparable = days.flatMap(day=>day.amount !== null && !day.amount.startsWith('-') ? [{...day,amount:day.amount}] : []);
  const payer = await openRouterForecastScopeKey(job.connectionId,job.generation);
  const sample = makeIssuedForecastSample('openrouter',now,payer,currency,comparable);
  if (!sample) return;

  // Recheck the complete training series and committed snapshot before issuing.
  const proof = JSON.stringify(days.map(day=>[day.date,day.observedAt,day.amount,day.withdrawnAt]));
  const guard = {
    current:`c.status='connected' AND c.last_collected_at=?12 AND ?13=(
      WITH RECURSIVE ${daysInWindow("substr(?4,1,7)||'-01'",'?4')}
      SELECT json_group_array(json_array(d.date,r.observed_at,${openRouterMatchedAmount('d.date')},w.observed_at) ORDER BY d.date)
      FROM days d ${openRouterDayJoins('c.id','d.date')})`,
    args:[job.observedAt,proof]
  };
  await db.batch([issuedForecastWrite(db,{...job,providerId:'openrouter'},sample,asOf,clock,guard)]);
}
