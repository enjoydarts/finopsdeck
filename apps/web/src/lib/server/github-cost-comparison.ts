import { githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import { connectionLimit } from './connection-limit.ts';
import type { DailyCostEvidenceReport, DailyCostReading } from './daily-cost-evidence.ts';
import type { Connection } from './data.ts';
import { activeGitHubPersonalLedgerDay, githubPersonalAbsence, githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { validGitHubCostAmount } from './github-cost-product-receipts.ts';
import { projectRulesAt } from './project-history.ts';

const reportLimit = 512;
const projectLimit = 128;
type PersonalConnection = Pick<Connection,'id'|'label'|'status'>;

function personalCharge(alias: string) {
  return `${alias}.metric_id = '${githubPersonalMeteredMetric}' AND ${alias}.source_type = 'provider_api'
    AND ${alias}.scope = 'account' AND ${alias}.grain = 'daily' AND ${alias}.resource_id IS NULL
    AND ${alias}.mapping_version = 'github/1' AND ${alias}.source_ref = '${githubPersonalSummaryUrl}'
    AND ${alias}.billing_currency = 'USD' AND ${alias}.billed_cost IS NULL`;
}

function hashedPayer(alias:string) {
  return `length(${alias}.billing_account_key) = 64 AND ${alias}.billing_account_key NOT GLOB '*[^a-f0-9]*'`;
}

function closedDay(alias:string) {
  return `${alias}.charge_period_start = strftime('%Y-%m-%dT00:00:00.000Z',${alias}.charge_period_start,'+0 days')
    AND ${alias}.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ',${alias}.charge_period_start,'+1 day')
    AND ${alias}.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ',${alias}.observed_at,'+0 days')
    AND ${alias}.charge_period_end <= ${alias}.observed_at`;
}

// The saved ledger keys distinguish personal scopes even on accounts with no recent charges.
// Prefix seeks avoid walking years of organization charges just to populate the connection selector.
function personalAccounts(explicit:boolean) {
  return `candidates AS MATERIALIZED (SELECT id,label,status FROM connections WHERE provider_id='github'
    ${explicit ? 'AND id = ?2' : ''} LIMIT ${connectionLimit+1}),
  accounts AS MATERIALIZED (SELECT c.* FROM candidates c WHERE (SELECT COUNT(*) FROM candidates) <= ${connectionLimit} AND (
    EXISTS (SELECT 1 FROM cost_records m WHERE m.connection_id = c.id
      AND m.source_record_key >= '["github.daily_metered_cost","user/'
      AND m.source_record_key < '["github.daily_metered_cost","user/' || char(127)
      AND ${personalCharge('m')} AND ${hashedPayer('m')} AND ${closedDay('m')}
      AND m.completeness = 'complete' AND m.reported_cost IS NOT NULL AND m.observed_at <= ?1)
    OR EXISTS (SELECT 1 FROM cost_records absent WHERE absent.connection_id = c.id
      AND absent.source_record_key >= '["github/personal-absence",'
      AND absent.source_record_key < '["github/personal-absence",' || char(127)
      AND ${githubPersonalAbsence('absent')} AND ${hashedPayer('absent')} AND ${closedDay('absent')}
      AND length(absent.resource_id) BETWEEN 6 AND 25 AND absent.resource_id GLOB 'user/[1-9]*' AND substr(absent.resource_id,6) NOT GLOB '*[^0-9]*'
      AND absent.completeness IN ('partial','unknown') AND absent.observed_at <= ?1)))`;
}

export async function githubPersonalCostConnections(db:D1Database, now = new Date().toISOString()): Promise<PersonalConnection[]> {
  const {results} = await db.prepare(`WITH ${personalAccounts(false)} SELECT id,label,status FROM accounts ORDER BY label,id`)
    .bind(now).all<PersonalConnection>();
  return results;
}

interface Receipt {
  candidates:number; accounts:number; payerCount:number; total:number; id:string|null; label:string|null;
  date:string|null; amount:string|null; sourceRecordKey:string; chargeStart:string; chargeEnd:string; observedAt:string; rules:string;
}

export async function loadGitHubPersonalCostEvidence(db:D1Database, options:{
  start:string; end:string; observedThrough:string; exclude?:{start:string;end:string}; includeProjects?:boolean; connectionId?:string;
}):Promise<DailyCostEvidenceReport> {
  const {connectionId,observedThrough,includeProjects,start,end,exclude} = options;
  const rules = includeProjects ? projectRulesAt('r.connection_id',"strftime('%Y-%m-%dT%H:%M:%fZ',r.charge_period_end,'-0.001 seconds')",projectLimit+1) : "'[]'";
  const {results} = await db.prepare(`WITH ${personalAccounts(connectionId !== undefined)},
    scope AS (SELECT (SELECT count(*) FROM candidates) AS candidates,count(*) AS accounts,
      CASE WHEN count(*)=1 THEN min(id) END AS id FROM accounts),
    inputs AS MATERIALIZED (
      SELECT m.connection_id,m.metric_id,m.source_ref,m.billing_account_key,m.source_record_key,m.observed_at,
        m.charge_period_start,m.charge_period_end,m.completeness,
        CASE WHEN length(CAST(m.reported_cost AS BLOB)) <= 228 THEN m.reported_cost END AS reported_cost
      FROM scope s CROSS JOIN cost_records m INDEXED BY cost_records_github_personal_charge_days
      WHERE m.connection_id = s.id AND ${personalCharge('m')} AND ${hashedPayer('m')}
        AND m.charge_period_start >= ?3 AND m.charge_period_start < ?4 AND m.observed_at <= ?1
        AND (m.charge_period_start < ?5 OR m.charge_period_start >= ?6) AND ${closedDay('m')}
      LIMIT ${reportLimit+1}
    ), stats AS (SELECT count(*) AS total,count(DISTINCT billing_account_key) AS payerCount FROM inputs),
    ranked AS (
      SELECT m.*,DENSE_RANK() OVER (PARTITION BY m.charge_period_start ORDER BY m.observed_at DESC) AS revision,
        count(*) OVER (PARTITION BY m.charge_period_start,m.observed_at) AS tied
      FROM inputs m,stats WHERE stats.total <= ${reportLimit} AND stats.payerCount = 1
    ), receipts AS (
      SELECT m.*,CASE WHEN m.tied=1 AND m.completeness='complete' AND m.reported_cost IS NOT NULL
        AND ${activeGitHubPersonalLedgerDay('?')}
        AND NOT EXISTS (SELECT 1 FROM cost_records peer INDEXED BY cost_records_github_personal_charge_payer
          WHERE ${personalCharge('peer')} AND peer.billing_account_key=m.billing_account_key
            AND peer.charge_period_start=m.charge_period_start AND peer.charge_period_end=m.charge_period_end
            AND peer.observed_at BETWEEN m.observed_at AND ?1 AND peer.connection_id <> m.connection_id
            AND peer.completeness='complete' AND peer.reported_cost IS NOT NULL AND peer.reported_cost <> m.reported_cost)
        THEN m.reported_cost END AS amount FROM ranked m WHERE m.revision=1
    )
    SELECT s.candidates,s.accounts,s.id,a.label,stats.total,stats.payerCount,
      substr(r.charge_period_start,1,10) AS date,r.source_record_key AS sourceRecordKey,r.amount,
      r.charge_period_start AS chargeStart,r.charge_period_end AS chargeEnd,r.observed_at AS observedAt,
      CASE WHEN r.amount IS NOT NULL THEN ${rules} ELSE '[]' END AS rules
    FROM scope s CROSS JOIN stats LEFT JOIN accounts a ON a.id=s.id LEFT JOIN receipts r ON 1 ORDER BY r.charge_period_start`)
    .bind(observedThrough,connectionId ?? null,...[start,end,exclude?.start ?? end,exclude?.end ?? end].map(date=>date+'T00:00:00.000Z'),
      observedThrough).all<Receipt>();
  const scope = results[0]!;
  const connection = scope.id === null ? null : {id:scope.id,label:scope.label!};
  const empty = (state:'no_connection'|'ambiguous_scope'|'too_many'):DailyCostEvidenceReport =>
    ({state,connection,rows:[],currencies:[]});
  if (scope.candidates > connectionLimit || scope.total > reportLimit) return empty('too_many');
  if (scope.accounts === 0) return empty('no_connection');
  if (!connection || scope.payerCount > 1) return empty('ambiguous_scope');
  const rows:DailyCostReading[] = [];
  for (const {date,amount,sourceRecordKey,chargeStart,chargeEnd,observedAt,rules} of results) {
    if (!date || !validGitHubCostAmount(amount)) continue;
    const projects:DailyCostReading['projects'] = JSON.parse(rules);
    if (projects.length > projectLimit) return empty('too_many');
    rows.push({date,amount,currency:'USD',sourceRecordKey,chargeStart,chargeEnd,observedAt,projects});
  }
  return {state:'ready',connection,rows,currencies:scope.total ? ['USD'] : []};
}
