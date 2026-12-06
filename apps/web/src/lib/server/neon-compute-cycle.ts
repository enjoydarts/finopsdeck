import { loadNeonComputeCycleBoundary } from './neon-compute-cycle-boundary.ts';
import { loadNeonComputeCycleIssues } from './neon-compute-cycle-issues.ts';
import { neonComputeCycleForecast } from './neon-compute-cycle-model.ts';
import { loadNeonComputeEstimate } from './neon-compute-estimate.ts';

export async function loadNeonComputeCycle(db:D1Database,id:string,now:Date,
  estimate?:Awaited<ReturnType<typeof loadNeonComputeEstimate>>) {
  const selected = estimate === undefined ? await loadNeonComputeEstimate(db,id) : estimate;
  if (!selected?.active) return {forecast:null,backtest:null,recordable:false};
  const quote = selected.quote;
  const [boundary,issues] = await Promise.all([
    quote?.periodEnd === null ? loadNeonComputeCycleBoundary(db,id,quote,now) : null,
    loadNeonComputeCycleIssues(db,id,now)
  ]);
  const forecast = quote?.periodEnd === null ? neonComputeCycleForecast(quote,boundary,now) : null;
  const backtest = issues.find(issue=>issue.score !== null) ?? issues[0] ?? null;
  const recordable = forecast?.state === 'ready' && !issues.some(issue=>issue.periodEnd === forecast.periodEnd);
  return {forecast,backtest,recordable};
}
