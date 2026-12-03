import { anthropicAnalyticsCostRef, ociCostAnalysisRef, openaiOrganizationCostRef } from './cost-mapping.ts';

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

// These reports can include charges that overlap a registered contract.
export const utcDailyReportedCostSources = {
  oci: {providerId:'oci',metricId:'oci.daily_cost',sourceRef:ociCostAnalysisRef,maturityDays:2},
  openai: {providerId:'openai',metricId:'openai.daily_cost',sourceRef:openaiOrganizationCostRef,maturityDays:1}
} as const;
