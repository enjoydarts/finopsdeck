/**
 * Only include complete UTC daily series whose upstream data represents variable usage charges.
 * Anthropic's Analytics API bills Priority Tier commitments separately from its usage-cost series.
 * https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api
 */
export const utcDailyVariableCostMetrics = ['anthropic.daily_cost'] as const;
