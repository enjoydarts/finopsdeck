import {openaiOrganizationCostRef} from '../../../../../packages/providers/src/cost-mapping.ts';
import {activeOpenRouterLedgerDay, openRouterActivityMetric, openRouterActivitySourceRef} from './openrouter-activity-evidence.ts';
import {canonicalGitHubLedgerAmount, githubPersonalMeteredMetric} from './github-cost-coverage.ts';
import {activeGitHubOrganizationLedgerDay, verifiedGitHubOrganizationAmount} from './github-organization-cost-coverage.ts';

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

function organizationDayReceipt(day:BudgetDayExpressions,payer:string):string {
  return `FROM cost_records orgDay
    WHERE orgDay.connection_id=${day.connectionId} AND orgDay.billing_account_key=${payer}
      AND orgDay.metric_id=${day.metricId} AND orgDay.billing_currency=${day.currency}
      AND orgDay.charge_period_start=${day.start} AND orgDay.charge_period_end=${day.end}
      ${day.asOf ? 'AND orgDay.observed_at<='+day.asOf : ''}
      AND ${verifiedGitHubOrganizationAmount('orgDay')} AND ${activeGitHubOrganizationLedgerDay(day.asOf,'orgDay')}
    ORDER BY orgDay.observed_at DESC,orgDay.source_record_key LIMIT 1`;
}

export function githubOrganizationBudgetDailyAmount(day:BudgetDayExpressions,payer:string):string {
  return `(SELECT orgDay.reported_cost ${organizationDayReceipt(day,payer)})`;
}

// SKU dimensions are URI-encoded individually. Only the account prefix can change on a rename.
export function githubOrganizationSkuAccount(resource:string):string {
  const prefixEnd = `instr(${resource},'/')`;
  return `substr(${resource},1,${prefixEnd}+instr(substr(${resource},${prefixEnd}+1),'/')-1)`;
}

export function githubOrganizationSkuBudgetDailyAmount(day:BudgetDayExpressions,payer:string,resource:string):string {
  const receipt = organizationDayReceipt({...day,metricId:`'${githubPersonalMeteredMetric}'`},payer);
  return `(WITH sku_receipt AS MATERIALIZED (
      SELECT orgDay.connection_id,orgDay.source_record_key ->> 1 AS account,orgDay.observed_at,
        orgDay.charge_period_start,orgDay.charge_period_end ${receipt}
    ), sku_target AS MATERIALIZED (
      SELECT substr(${resource},length(${githubOrganizationSkuAccount(resource)})+1) AS suffix
      WHERE ${day.metricId}='github.daily_net_cost' AND ${day.currency}='USD'
        AND (${resource} GLOB 'organization-id/*/*' OR ${resource} GLOB 'organization/*/*')
    )
    SELECT CASE WHEN count(*)=1 THEN max(CASE WHEN s.source='api' AND s.kind='cost' AND s.unit='money'
      AND s.coverage='resource' AND s.quality='actual' AND s.completeness='complete'
      AND ${canonicalGitHubLedgerAmount('s','value')} THEN s.value END) END
    FROM sku_receipt d CROSS JOIN sku_target t CROSS JOIN observations s INDEXED BY observations_snapshot_period
    WHERE t.suffix GLOB '/?*/?*/?*' AND t.suffix NOT GLOB '*/*/*/*/*' AND instr(t.suffix,'//')=0
      AND s.connection_id=d.connection_id AND s.resource_id=d.account || t.suffix AND s.metric_id='github.daily_net_cost'
      AND s.currency='USD' AND s.observed_at=d.observed_at AND s.period_start=d.charge_period_start AND s.period_end=d.charge_period_end)`;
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
