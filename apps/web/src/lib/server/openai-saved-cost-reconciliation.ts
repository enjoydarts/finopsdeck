import { parseDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { OpenAiCostBreakdown, OpenAiCostRange } from '../../../../../packages/providers/openai/cost-breakdown.ts';
import { loadDailyCostEvidence, type DailyCostEvidenceReport } from './daily-cost-evidence.ts';

type ReconciliationRow = {
  day: string;
  currency: string;
  liveTotal: string | null;
  savedTotal: string | null;
  savedObservedAt: string | null;
  difference: string | null;
  status: 'matched' | 'different' | 'missing-saved' | 'missing-live';
};

export type SavedCostReconciliation =
  | { state: 'ready'; rows: ReconciliationRow[] }
  | { state: 'unavailable' };

const dayMilliseconds = 86_400_000;
const rowKey = (day: string, currency: string) => day + ':' + currency;

export function loadOpenAiSavedCosts(db: D1Database, connectionId: string, range: OpenAiCostRange, now: Date) {
  const end = new Date(Date.parse(range.to) + dayMilliseconds).toISOString().slice(0,10);
  return loadDailyCostEvidence(db,{
    provider:'openai',connectionId,start:range.from,end,observedThrough:now.toISOString()
  });
}

export function reconcileOpenAiSavedCosts(report: OpenAiCostBreakdown,
  saved: DailyCostEvidenceReport | null): SavedCostReconciliation {
  if (saved?.state !== 'ready') return {state:'unavailable'};
  const pairs = new Map<string, Pick<ReconciliationRow,'day'|'currency'|'liveTotal'>>();
  for (const {day,currencies} of report.days) {
    for (const {currency,total:liveTotal} of currencies) {
      if (liveTotal !== null) pairs.set(rowKey(day,currency),{day,currency,liveTotal});
    }
  }
  const savedByKey = new Map<string, (typeof saved.rows)[number]>();
  for (const receipt of saved.rows) {
    try {
      parseDecimal(receipt.amount);
    } catch {
      continue;
    }
    const {date:day,currency} = receipt;
    const key = rowKey(day,currency);
    savedByKey.set(key,receipt);
    if (!pairs.has(key)) pairs.set(key,{day,currency,liveTotal:null});
  }

  const rows = [...pairs].sort(([left],[right])=>left.localeCompare(right)).map(([key,pair]): ReconciliationRow => {
    const receipt = savedByKey.get(key);
    const savedTotal = receipt?.amount ?? null;
    const difference = pair.liveTotal !== null && savedTotal !== null
      ? subtractDecimal(pair.liveTotal,savedTotal) : null;
    const status = difference !== null ? (difference === '0' ? 'matched' : 'different') :
      pair.liveTotal !== null ? 'missing-saved' : 'missing-live';
    return {...pair,savedTotal,savedObservedAt:receipt?.observedAt ?? null,difference,status};
  });
  return {state:'ready',rows};
}
