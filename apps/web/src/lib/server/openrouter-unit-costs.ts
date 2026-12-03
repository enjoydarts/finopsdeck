import { z } from 'zod';
import { addDecimal, divideDecimal, multiplyDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { historyDate } from './history.ts';
import { isOpenRouterLedgerAmount, openRouterDayJoins, openRouterMatchedAmount } from './openrouter-activity-evidence.ts';

const dayLength = 86_400_000;
const maxDays = 31;
const count = /^(?:0|[1-9]\d{0,227})$/;

export const openRouterUnitCostScope = z.strictObject({connectionId:z.uuid(),from:z.iso.date(),to:z.iso.date()});

export type OpenRouterUnitCostDay = {
  date: string;
  amount: string | null;
  requests: string | null;
  prompt: string | null;
  completion: string | null;
};

export function openRouterUnitCostDates(from: string, to: string, now: Date): string[] | null {
  if (!historyDate(from) || !historyDate(to) || !Number.isFinite(now.getTime())) return null;
  const start = Date.parse(from);
  const end = Date.parse(to);
  const days = 1 + (end-start)/dayLength;
  if (days < 1 || days > maxDays || end+dayLength > now.getTime()) return null;
  return Array.from({length:days},(_,index)=>new Date(start+dayLength*index).toISOString().slice(0,10));
}

function sum(values: readonly string[]): string {
  return values.reduce((total,value)=>addDecimal(total,value),'0');
}

function sumCounts(values: readonly (string|null)[]): string | null {
  return values.every((value):value is string => value !== null && count.test(value)) ? sum(values) : null;
}

export function summarizeOpenRouterUnitCosts(days: readonly OpenRouterUnitCostDay[]) {
  const amounts = days.map(day=>day.amount);
  if (!amounts.length || !amounts.every((value):value is string=>value !== null)) return null;
  const total = sum(amounts);
  const requests = sumCounts(days.map(day=>day.requests));
  const tokens = sumCounts(days.flatMap(day=>[day.prompt,day.completion]));
  function unitCost(quantity: string|null, per: string) {
    return quantity === null ? null : {
      quantity,value:quantity === '0' ? null : divideDecimal(multiplyDecimal(total,per),quantity)
    };
  }
  return {total,perRequest:unitCost(requests,'1'),perThousandTokens:unitCost(tokens,'1000')};
}

type RawDay = OpenRouterUnitCostDay & {observedAt:string|null};
const unitMetrics = "('openrouter.daily_requests','openrouter.daily_prompt_tokens','openrouter.daily_completion_tokens')";

/** Match numerator and denominator to the same full account-day retrieval. */
export async function loadOpenRouterUnitCosts(db: D1Database, input: {
  connectionId:string;from:string;to:string;now?:Date;
}) {
  const now = input.now ?? new Date();
  const dates = openRouterUnitCostDates(input.from,input.to,now);
  if (!dates) return null;
  const {results} = await db.prepare(`
    WITH selected AS (
      SELECT id FROM connections WHERE provider_id='openrouter' AND id=?1
    ), days AS (SELECT value AS day FROM json_each(?2)),
    matched AS MATERIALIZED (
      SELECT d.day,a.id,r.observed_at AS observedAt,${openRouterMatchedAmount('d.day')} AS amount
      FROM selected a CROSS JOIN days d ${openRouterDayJoins('a.id','d.day','?3')}
      WHERE r.observed_at IS NULL OR r.observed_at BETWEEN (date(d.day,'+1 day') || 'T00:00:00.000Z') AND ?3
    ), quantities AS (
      SELECT d.day,o.metric_id,CASE WHEN COUNT(DISTINCT o.value)=1 THEN MIN(o.value) END AS amount
      FROM matched d CROSS JOIN observations o INDEXED BY observations_by_connection_time
      WHERE d.amount IS NOT NULL AND o.connection_id=d.id AND o.observed_at=d.observedAt
        AND o.period_start=d.day || 'T00:00:00.000Z' AND o.period_end=date(d.day,'+1 day') || 'T00:00:00.000Z'
        AND o.metric_id IN ${unitMetrics} AND o.resource_id='account' AND o.source='api'
        AND o.kind='period_total' AND o.quality='actual' AND o.completeness='complete' AND o.coverage='account'
        AND o.currency='' AND o.unit=CASE o.metric_id WHEN 'openrouter.daily_requests' THEN 'requests' ELSE 'tokens' END
      GROUP BY d.day,o.metric_id
    )
    SELECT d.day AS date,d.amount,d.observedAt,
      MAX(CASE WHEN q.metric_id='openrouter.daily_requests' THEN q.amount END) AS requests,
      MAX(CASE WHEN q.metric_id='openrouter.daily_prompt_tokens' THEN q.amount END) AS prompt,
      MAX(CASE WHEN q.metric_id='openrouter.daily_completion_tokens' THEN q.amount END) AS completion
    FROM matched d LEFT JOIN quantities q ON q.day=d.day GROUP BY d.day ORDER BY d.day
  `).bind(input.connectionId,JSON.stringify(dates),now.toISOString()).all<RawDay>();
  const days = results.map(({amount,observedAt,...day})=>({
    ...day,amount:isOpenRouterLedgerAmount(amount,observedAt) ? amount : null
  }));
  const missing = dates.length-days.filter(day=>day.amount!==null).length;
  return {days:dates.length,missing,result:missing === 0 ? summarizeOpenRouterUnitCosts(days) : null};
}

export async function readOpenRouterUnitCostReport(db:D1Database,scope:z.infer<typeof openRouterUnitCostScope>,now:Date) {
  const connectionId = scope.connectionId.toLowerCase();
  const report = await loadOpenRouterUnitCosts(db,{...scope,connectionId,now});
  return report ? {provider:'openrouter' as const,...scope,connectionId,currency:'USD' as const,
    reportingTimeZone:'UTC' as const,...report} : null;
}
