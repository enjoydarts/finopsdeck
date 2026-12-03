import {openaiOrganizationCostRef} from '../../../../../packages/providers/src/cost-mapping.ts';
import {activeOpenRouterLedgerDay, openRouterActivityMetric, openRouterActivitySourceRef} from './openrouter-activity-evidence.ts';

const openaiDailyCostMetric = 'openai.daily_cost';
export const budgetDailyLedgerMetrics = [openaiDailyCostMetric,openRouterActivityMetric] as const;

export function usesBudgetDailyLedger(metricId:string):boolean {
  return budgetDailyLedgerMetrics.some(metric=>metric === metricId);
}

interface BudgetDayExpressions {
  metricId:string;
  connectionId:string;
  currency:string;
  start:string;
  end:string;
  asOf?:string;
}

/** Trusted SQL expressions for one connection, original currency and completed UTC day. */
export function budgetDailyLedgerAmount(day:BudgetDayExpressions):string {
  const asOf = day.asOf ? 'budget_day.cutoff' : undefined;
  const accountDay = `m.connection_id=budget_day.connection_id AND m.source_type='provider_api'
    AND m.scope='account' AND m.grain='daily' AND m.resource_id IS NULL
    AND m.charge_period_start=budget_day.start_at AND m.charge_period_end=budget_day.end_at
    AND m.observed_at>=budget_day.end_at ${asOf ? `AND m.observed_at<=${asOf}` : ''}`;
  const reported = `m.completeness='complete' AND m.billing_currency=budget_day.currency
    AND m.billing_account_key IS NULL AND m.focus_input_version IS NULL AND m.billed_cost IS NULL
    AND m.effective_cost IS NULL AND m.list_cost IS NULL AND m.contracted_cost IS NULL
    AND m.estimated_cost IS NULL AND m.manual_cost IS NULL
    AND m.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',m.observed_at)`;

  // The two most recent indexed OpenAI rows suffice to distinguish a unique latest receipt
  // from a tie. Eligibility is assessed on the winning timestamp across all native currencies.
  return `(WITH budget_day(metric_id,connection_id,currency,start_at,end_at,cutoff) AS (
      SELECT ${day.metricId},${day.connectionId},${day.currency},${day.start},${day.end},${day.asOf ?? 'NULL'}
    ), budget_report(amount) AS MATERIALIZED (
      SELECT CASE budget_day.metric_id WHEN '${openaiDailyCostMetric}' THEN (
        SELECT CASE WHEN count(*)=1 THEN max(eligible_amount) END FROM (
          SELECT m.observed_at,CASE WHEN ${reported}
            AND m.mapping_version='openai/1' AND m.source_ref='${openaiOrganizationCostRef}'
            AND NOT EXISTS (SELECT 1 FROM openai_daily_cost_absences absent WHERE absent.connection_id=m.connection_id
              AND absent.charge_day=substr(m.charge_period_start,1,10) AND absent.observed_at>=m.observed_at
              ${asOf ? `AND absent.observed_at<=${asOf}` : ''}) THEN m.reported_cost END AS eligible_amount
          FROM cost_records m INDEXED BY cost_records_openai_charge_days
          WHERE m.metric_id='${openaiDailyCostMetric}' AND ${accountDay} AND m.billing_currency GLOB '[A-Z][A-Z][A-Z]'
          ORDER BY m.observed_at DESC LIMIT 2
        ) GROUP BY observed_at ORDER BY observed_at DESC LIMIT 1
      ) WHEN '${openRouterActivityMetric}' THEN (
        SELECT m.reported_cost FROM cost_records m WHERE ${accountDay} AND ${reported}
          AND m.metric_id='${openRouterActivityMetric}' AND m.mapping_version='openrouter/2'
          AND m.billing_currency='USD' AND m.source_ref='${openRouterActivitySourceRef}'
          AND m.source_record_key=json_array('${openRouterActivityMetric}','account','USD',budget_day.start_at,budget_day.end_at)
          AND ${activeOpenRouterLedgerDay(asOf)}
      ) END FROM budget_day
    )
    SELECT CASE WHEN trim(amount,'-0.')='' THEN '0'
      WHEN instr(amount,'.')>0 THEN rtrim(rtrim(amount,'0'),'.') ELSE amount END
    FROM budget_report WHERE typeof(amount)='text' AND length(CAST(amount AS BLOB)) BETWEEN 1 AND 228
      AND instr(amount,char(0))=0 AND amount NOT GLOB '*[^0-9.-]*' AND json_valid(amount))`;
}
