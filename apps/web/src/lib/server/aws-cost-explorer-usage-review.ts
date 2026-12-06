import { z } from 'zod';
import { awsCostExplorerDay } from '../../../../../packages/plugin-sdk/src/aws-cost-explorer.ts';
import { loadAwsCostExplorer } from './aws-cost-explorer.ts';
import { assessAwsCostExplorerUsage } from './aws-cost-explorer-usage-assessment.ts';
import { loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { awsCostExplorerUsageGrouping, reportedCurrencies } from './aws-cost-explorer-partitions.ts';

export { awsCostExplorerUsageGrouping };

export const awsCostExplorerUsageScope = z.strictObject({
  connectionId:z.uuid(),
  date:z.string().length(10).refine(awsCostExplorerDay).optional()
});

type Saved = NonNullable<Awaited<ReturnType<typeof loadAwsCostExplorer>>>;

/** Review only the active connection's already captured, explicitly scoped report. */
export async function reviewSavedAwsCostExplorerUsage(db:D1Database,saved:Saved|null,date?:string) {
  const report = saved?.report;
  if (!saved?.available || !report || !Array.isArray(report.days) || !awsCostExplorerUsageGrouping(report.grouping)) return null;
  const target = date ?? report.to;
  if (!awsCostExplorerDay(target) || target < report.from || target > report.to) return null;
  const currencies = [...new Set(report.days.flatMap(reportedCurrencies))];
  const thresholds = await loadCostAnomalyThresholds(db,currencies);
  const result = assessAwsCostExplorerUsage(report,target,thresholds);
  return result && {...result,from:report.from,to:report.to,observedAt:report.observedAt};
}

export async function readAwsCostExplorerUsage(db:D1Database,{connectionId,date}:z.infer<typeof awsCostExplorerUsageScope>) {
  return reviewSavedAwsCostExplorerUsage(db,await loadAwsCostExplorer(db,connectionId.toLowerCase()),date);
}
