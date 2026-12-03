import { anthropicAnalyticsCostRef, ociCostAnalysisRef } from './cost-mapping.ts';

/**
 * Only include complete UTC daily series whose upstream data represents variable usage charges.
 * Anthropic's Analytics API bills Priority Tier commitments separately from its usage-cost series.
 * https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api
 */
export const utcDailyVariableCostSources = [{
  providerId: 'anthropic',
  metricId: 'anthropic.daily_cost',
  currency: 'USD',
  sourceRef: anthropicAnalyticsCostRef,
  mappingVersion: 'anthropic/1'
}] as const;

export const utcDailyVariableCostMetrics = utcDailyVariableCostSources.map(source => source.metricId);

// Cost Analysis reports consumption in the tenancy, with no independent
// evidence to exclude charges that overlap a registered recurring contract.
export const ociReportedCostForecast = {
  providerId: 'oci', metricId: 'oci.daily_cost', sourceRef: ociCostAnalysisRef
} as const;
