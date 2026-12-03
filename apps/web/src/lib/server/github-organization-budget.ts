import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubOrganizationSummarySource, isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CollectionJob } from './collector.ts';
import { verifiedGitHubOrganizationAmount } from './github-organization-cost-coverage.ts';

export interface GitHubOrganizationBudgetScope {resource:string; payer:string}

export async function githubOrganizationBudgetScope(page:CollectionPage):Promise<GitHubOrganizationBudgetScope|null> {
  const window = page.completedDailyCostWindow;
  const resource = window?.accountReceipt?.billingAccountId;
  const prefix = 'organization-id/';
  if (!resource?.startsWith(prefix) || !isGitHubOrganizationId(resource.slice(prefix.length)) ||
      !page.sources?.some(source => source.id === githubOrganizationSummarySource &&
        (source.status === 'available' || source.status === 'no_data'))) return null;

  const payer = await accountKey('github',resource.slice(prefix.length));
  return {resource,payer};
}

export const githubOrganizationProposedBudgetRules = `SELECT connection_id,stable_resource AS resource_id,metric_id,currency,
  min(coverage) AS coverage,min(measurement) AS measurement,min(threshold) AS threshold,min(notify) AS notify,min(revision) AS revision
  FROM targets GROUP BY connection_id,stable_resource,metric_id,currency
  HAVING count(DISTINCT json_array(coverage,measurement,threshold,notify))=1`;

export function githubOrganizationBudgetTargets(job:CollectionJob,scope:GitHubOrganizationBudgetScope) {
  const historyGuard = job.historyDate === undefined ? '' : `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id=c.id AND h.status='pending' AND h.next_date=?6)`;
  const args = [job.connectionId,job.generation,job.leaseToken,scope.resource,scope.payer,
    ...(job.historyDate === undefined ? [] : [job.historyDate])] as const;
  const targets = `WITH old_rules AS MATERIALIZED (
    SELECT r.*,CASE WHEN r.coverage='account' THEN r.resource_id
      ELSE substr(r.resource_id,1,12+instr(substr(r.resource_id,14),'/')) END AS legacy_account
    FROM budget_rules r JOIN connections c ON c.id=r.connection_id
    WHERE r.connection_id=?1 AND c.provider_id='github' AND c.generation=?2 AND c.lease_token=?3 AND c.status<>'paused'
      AND r.resource_id GLOB 'organization/*' AND r.currency='USD'
      AND ((r.metric_id='github.daily_metered_cost' AND r.coverage='account')
        OR (r.metric_id='github.daily_net_cost' AND r.coverage='resource')) ${historyGuard}
  ), aliases AS MATERIALIZED (
    SELECT r.*,printf('["github.daily_metered_cost",%s,"USD",',json_quote(r.legacy_account)) AS old_key,
      ?4 || substr(r.resource_id,length(r.legacy_account)+1) AS stable_resource FROM old_rules r
  ), targets AS MATERIALIZED (
    SELECT a.* FROM aliases a WHERE EXISTS (SELECT 1 FROM cost_records proof
      WHERE proof.connection_id=a.connection_id AND proof.source_record_key>=a.old_key
        AND proof.source_record_key<a.old_key || char(127) AND proof.billing_account_key=?5
        AND ${verifiedGitHubOrganizationAmount('proof')})
  )`;
  return {targets,args};
}

/** Carry rules tied to a verified old login onto the stable organization resource. */
export function githubOrganizationBudgetRuleWrites(db:D1Database,job:CollectionJob,scope:GitHubOrganizationBudgetScope|null) {
  if (!scope) return [];
  const {targets,args} = githubOrganizationBudgetTargets(job,scope);
  const moved = `, moved AS MATERIALIZED (
    SELECT t.* FROM targets t JOIN budget_rules r ON r.connection_id=t.connection_id AND r.resource_id=t.stable_resource
      AND r.metric_id=t.metric_id AND r.currency=t.currency AND r.coverage=t.coverage AND r.measurement=t.measurement
      AND r.threshold=t.threshold AND r.notify=t.notify
  )`;
  const original = (alias:string) => `t.connection_id=${alias}.connection_id AND t.resource_id=${alias}.resource_id
    AND t.metric_id=${alias}.metric_id AND t.currency=${alias}.currency`;

  return [
    db.prepare(`${targets}
      INSERT INTO budget_rules (connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision)
      ${githubOrganizationProposedBudgetRules}
      ON CONFLICT DO NOTHING`).bind(...args),
    db.prepare(`${targets}${moved}
      UPDATE OR IGNORE threshold_alerts AS a SET resource_id=(SELECT t.stable_resource FROM moved t WHERE ${original('a')})
      WHERE a.connection_id=?1 AND a.kind='budget_threshold' AND EXISTS (SELECT 1 FROM moved t WHERE ${original('a')})`).bind(...args),
    db.prepare(`${targets}${moved}
      DELETE FROM budget_rules AS r WHERE r.connection_id=?1 AND EXISTS (SELECT 1 FROM moved t WHERE ${original('r')})`).bind(...args)
  ];
}
