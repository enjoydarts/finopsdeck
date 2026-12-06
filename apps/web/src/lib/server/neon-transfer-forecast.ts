import { loadNeonTransferCycleBoundary } from './neon-compute-cycle-boundary.ts';
import { loadNeonTransferEstimate } from './neon-compute-estimate.ts';
import { neonTransferBacktest, neonTransferForecast } from './neon-transfer-forecast-model.ts';

export async function loadNeonTransferForecast(db:D1Database,id:string,now:Date,
  estimate?:Awaited<ReturnType<typeof loadNeonTransferEstimate>>) {
  const selected = estimate === undefined ? await loadNeonTransferEstimate(db,id) : estimate;
  if (!selected?.active || selected.connection.id !== id || !selected.quote) return {forecast:null,backtest:null};

  const quote = selected.quote;
  if (quote.periodEnd !== null) return {forecast:null,backtest:neonTransferBacktest(quote,now)};

  const boundary = await loadNeonTransferCycleBoundary(db,id,quote,now);
  return {forecast:neonTransferForecast(quote,boundary,now),backtest:null};
}
