import { githubAccountIdPattern, githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { connectionLimit } from './connection-limit.ts';
import { evidenceWindowCurrencies, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import type { Connection } from './data.ts';
import { canonicalGitHubLedgerAmount, githubPersonalAbsence, githubPersonalMarkerKey,
  githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { validGitHubCostAmount } from './github-cost-product-receipts.ts';
import { type GitHubEvidenceReport, githubOrganizationAccountEvidence, loadGitHubOrganizationCostEvidence } from './github-organization-cost-comparison.ts';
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
  return `length(CAST(${alias}.billing_account_key AS BLOB))=64 AND instr(${alias}.billing_account_key,char(0))=0
    AND ${alias}.billing_account_key NOT GLOB '*[^a-f0-9]*'`;
}

function closedDay(alias:string) {
  return `${alias}.charge_period_start = strftime('%Y-%m-%dT00:00:00.000Z',${alias}.charge_period_start,'+0 days')
    AND ${alias}.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ',${alias}.charge_period_start,'+1 day')
    AND ${alias}.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ',${alias}.observed_at,'+0 days')
    AND ${alias}.charge_period_end <= ${alias}.observed_at`;
}

function personalAbsence(alias:'absent'|'missing') {
  return `(${githubPersonalAbsence(alias)}) AND ${hashedPayer(alias)} AND ${closedDay(alias)}
    AND length(${alias}.resource_id) BETWEEN 6 AND 25 AND ${alias}.resource_id GLOB 'user/[1-9]*'
    AND substr(${alias}.resource_id,6) NOT GLOB '*[^0-9]*'
    AND ${alias}.completeness IN ('partial','unknown')
    AND ${alias}.source_record_key IN (${githubPersonalMarkerKey(alias)},${githubPersonalMarkerKey(alias,true)})`;
}

function absenceState(alias:'absent'|'missing') {
  return `CASE WHEN ${alias}.source_record_key=${githubPersonalMarkerKey(alias,true)} THEN 'conflicting'
    WHEN ${alias}.completeness='partial' THEN 'partial' ELSE 'empty' END`;
}

// The saved ledger keys distinguish personal scopes even on accounts with no recent charges.
// Prefix seeks avoid walking years of organization charges just to populate the connection selector.
export function githubPersonalAccountEvidence(connection:string,observedThrough:string) {
  return `(EXISTS (SELECT 1 FROM cost_records m WHERE m.connection_id = ${connection}.id
      AND m.source_record_key >= '["github.daily_metered_cost","user/'
      AND m.source_record_key < '["github.daily_metered_cost","user/' || char(127)
      AND ${personalCharge('m')} AND ${hashedPayer('m')} AND ${closedDay('m')}
      AND m.completeness = 'complete' AND m.reported_cost IS NOT NULL AND m.observed_at <= ${observedThrough})
    OR EXISTS (SELECT 1 FROM cost_records absent WHERE absent.connection_id = ${connection}.id
      AND absent.source_record_key >= '["github/personal-absence",'
      AND absent.source_record_key < '["github/personal-absence",' || char(127)
      AND ${personalAbsence('absent')} AND absent.observed_at <= ${observedThrough}))`;
}

export function githubCostAccountCtes(explicit:boolean,includeOrganizations:boolean) {
  return `candidates AS MATERIALIZED (SELECT id,label,status FROM connections WHERE provider_id='github'
    ${explicit ? 'AND id = ?2' : ''} LIMIT ${connectionLimit+1}),
  accounts AS MATERIALIZED (
    SELECT c.*,${githubPersonalAccountEvidence('c','?1')} AS personal,
      ${includeOrganizations ? githubOrganizationAccountEvidence('c','?1') : '0'} AS organization
    FROM candidates c WHERE (SELECT count(*) FROM candidates)<=${connectionLimit}
  )`;
}

export async function githubPersonalCostConnections(db:D1Database, now = new Date().toISOString()): Promise<PersonalConnection[]> {
  const {results} = await db.prepare(`WITH ${githubCostAccountCtes(false,false)} SELECT id,label,status FROM accounts WHERE personal ORDER BY label,id`)
    .bind(now).all<PersonalConnection>();
  return results;
}

type AbsenceState = 'empty' | 'partial' | 'conflicting';
type GitHubCandidate = {
  receiptState: AbsenceState | 'missing' | 'unverified' | 'comparable' | 'adjustment';
  observedAt:string|null;
};

interface Receipt {
  candidates:number; accounts:number; payerCount:number; userCount:number; total:number; id:string|null; label:string|null; organizationId:string|null;
  accountKey:string|null; accountUser:string|null;
  date:string|null; amount:string|null; sourceRecordKey:string; chargeStart:string; chargeEnd:string; observedAt:string; rules:string;
  verifiedKey:number; absence:AbsenceState|null; otherAbsence:string|null; peerConflictAt:string|null; tied:number;
}

export async function verifiedGitHubPersonalPayer(user:unknown,payer:string|null):Promise<boolean> {
  return typeof user==='string' && user.startsWith('user/') && githubAccountIdPattern.test(user.slice(5)) &&
    payer===await accountKey('github',user);
}

const refusalPriority = {unverified:0,empty:1,partial:2,conflicting:3} as const;

function refusal(row:Receipt):GitHubCandidate|null {
  const {absence,otherAbsence,peerConflictAt,tied,observedAt,amount} = row;
  const localState = absence ?? (tied>1 ? 'conflicting' : !validGitHubCostAmount(amount) || !row.verifiedKey ? 'unverified' : null);
  const blockers: Array<{state:keyof typeof refusalPriority;at:string}> =
    localState ? [{state:localState,at:observedAt}] : [];
  if (otherAbsence) {
    const [state,at] = JSON.parse(otherAbsence) as [AbsenceState,string];
    blockers.push({state,at});
  }
  if (peerConflictAt) blockers.push({state:'conflicting',at:peerConflictAt});
  blockers.sort((a,b) => b.at.localeCompare(a.at) || refusalPriority[b.state] - refusalPriority[a.state]);
  return blockers[0] ? {receiptState:blockers[0].state,observedAt:blockers[0].at} : null;
}

// Scope supplies one selected connection. Both the daily report and the incident transaction
// use these indexed reads to choose a revision and find contrary evidence from the same payer.
export function githubPersonalReceiptCtes(start:string,end:string,observedThrough:string,excludeRange=false) {
  const exclude = (alias:string) => excludeRange ? `AND (${alias}.charge_period_start < ?5 OR ${alias}.charge_period_start >= ?6)` : '';
  return `amounts AS MATERIALIZED (
      SELECT m.connection_id,m.billing_account_key,m.source_record_key,m.observed_at,m.charge_period_start,m.charge_period_end,
        CASE WHEN m.completeness='complete' AND m.source_revision IS NULL AND ${canonicalGitHubLedgerAmount('m')}
          THEN m.reported_cost END AS reported_cost,
        CASE WHEN length(CAST(m.source_record_key AS BLOB)) <= 256 AND json_valid(m.source_record_key)
          THEN m.source_record_key ->> 1 END AS payer_resource,
        NULL AS absence
      FROM scope s CROSS JOIN cost_records m INDEXED BY cost_records_github_personal_charge_days
      WHERE m.connection_id = s.id AND ${personalCharge('m')} AND ${hashedPayer('m')}
        AND m.charge_period_start >= ${start} AND m.charge_period_start < ${end} AND m.observed_at <= ${observedThrough}
        ${exclude('m')} AND ${closedDay('m')}
      LIMIT ${reportLimit+1}
    ), absences AS MATERIALIZED (
      SELECT missing.connection_id,missing.billing_account_key,missing.source_record_key,missing.observed_at,
        missing.charge_period_start,missing.charge_period_end,NULL AS reported_cost,missing.resource_id AS payer_resource,
        ${absenceState('missing')} AS absence
      FROM scope s CROSS JOIN cost_records missing INDEXED BY cost_records_github_personal_absence_days
      WHERE missing.connection_id=s.id AND missing.charge_period_start >= ${start} AND missing.charge_period_start < ${end}
        ${exclude('missing')} AND missing.observed_at <= ${observedThrough}
        AND ${personalAbsence('missing')}
      LIMIT ${reportLimit+1}
    ), inputs AS MATERIALIZED (
      SELECT * FROM amounts UNION ALL SELECT * FROM absences
    ), stats AS (SELECT count(*) AS total,count(DISTINCT billing_account_key) AS payerCount,count(DISTINCT payer_resource) AS userCount,
        min(billing_account_key) AS accountKey,min(payer_resource) AS accountUser FROM inputs),
    ranked AS (
      SELECT m.*,ROW_NUMBER() OVER (PARTITION BY m.charge_period_start ORDER BY m.observed_at DESC,
        CASE m.absence WHEN 'conflicting' THEN 3 WHEN 'partial' THEN 2 WHEN 'empty' THEN 1 ELSE 0 END DESC,m.source_record_key) AS revision,
        count(*) OVER (PARTITION BY m.charge_period_start,m.observed_at) AS tied
      FROM inputs m,stats WHERE stats.total <= ${reportLimit} AND stats.payerCount=1 AND stats.userCount<=1
    ), receipts AS MATERIALIZED (
      SELECT m.*,m.payer_resource IS NOT NULL AND m.source_record_key=
        json_array('${githubPersonalMeteredMetric}',m.payer_resource,'USD',m.charge_period_start,m.charge_period_end) AS verified_key,
      CASE WHEN m.payer_resource IS NOT NULL THEN (
        SELECT json_array(${absenceState('absent')},absent.observed_at)
        FROM cost_records absent INDEXED BY cost_records_github_personal_absence_payer
        JOIN connections owner ON owner.id=absent.connection_id AND owner.provider_id='github'
        WHERE absent.billing_account_key=m.billing_account_key AND absent.resource_id=m.payer_resource
          AND absent.charge_period_start=m.charge_period_start
          AND absent.charge_period_end=m.charge_period_end AND absent.observed_at BETWEEN m.observed_at AND ${observedThrough}
          AND ${personalAbsence('absent')}
        ORDER BY absent.observed_at DESC,(${absenceState('absent')}='conflicting') DESC,
          (${absenceState('absent')}='partial') DESC LIMIT 1
      ) END AS other_absence,
      CASE WHEN m.reported_cost IS NOT NULL THEN (
        SELECT peer.observed_at FROM cost_records peer INDEXED BY cost_records_github_personal_charge_payer
          JOIN connections owner ON owner.id=peer.connection_id AND owner.provider_id='github'
          WHERE ${personalCharge('peer')} AND peer.billing_account_key=m.billing_account_key
            AND peer.source_record_key=m.source_record_key
            AND peer.charge_period_start=m.charge_period_start AND peer.charge_period_end=m.charge_period_end
            AND peer.observed_at BETWEEN m.observed_at AND ${observedThrough} AND peer.connection_id <> m.connection_id
            AND ${closedDay('peer')} AND peer.completeness='complete' AND peer.source_revision IS NULL
            AND ${canonicalGitHubLedgerAmount('peer')} AND peer.reported_cost<>m.reported_cost
          ORDER BY peer.observed_at DESC LIMIT 1
        ) END AS peer_conflict_at
      FROM ranked m WHERE m.revision=1
    )`;
}

type EvidenceOptions = {
  start:string; end:string; observedThrough:string; exclude?:{start:string;end:string}; currentStart?:string; includeProjects?:boolean; includeForecastIdentity?:boolean;
  connectionId?:string; candidateDate?:string;
};

export function loadGitHubPersonalCostEvidence(db:D1Database,options:EvidenceOptions) {
  return loadGitHubCostEvidence(db,options,false);
}

export function loadGitHubOverviewCostEvidence(db:D1Database,options:EvidenceOptions):Promise<GitHubEvidenceReport> {
  return loadGitHubCostEvidence(db,options,true);
}

async function loadGitHubCostEvidence(db:D1Database,options:EvidenceOptions,includeOrganizations:boolean):
Promise<GitHubEvidenceReport & {candidate?:GitHubCandidate}> {
  const {connectionId,observedThrough,includeProjects,start,end,exclude,candidateDate} = options;
  const rules = includeProjects ? projectRulesAt('r.connection_id',"strftime('%Y-%m-%dT%H:%M:%fZ',r.charge_period_end,'-0.001 seconds')",projectLimit+1) : "'[]'";
  // Only a sole personal account supplies scope.id to the personal receipt CTEs.
  // A sole organization takes the indexed organization reader after this selection.
  const {results} = await db.prepare(`WITH ${githubCostAccountCtes(connectionId !== undefined,includeOrganizations)},
    scope AS (SELECT (SELECT count(*) FROM candidates) AS candidates,count(*) AS accounts,min(label) AS label,
      CASE WHEN count(*)=1 AND min(organization)=0 THEN min(id) END AS id,
      CASE WHEN count(*)=1 AND min(personal)=0 THEN min(id) END AS organizationId FROM accounts WHERE personal OR organization),
    ${githubPersonalReceiptCtes('?3','?4','?1',true)}
    SELECT s.candidates,s.accounts,s.id,s.organizationId,s.label,stats.total,stats.payerCount,stats.userCount,stats.accountKey,stats.accountUser,
      substr(r.charge_period_start,1,10) AS date,r.source_record_key AS sourceRecordKey,r.reported_cost AS amount,
      r.charge_period_start AS chargeStart,r.charge_period_end AS chargeEnd,r.observed_at AS observedAt,
      r.verified_key AS verifiedKey,r.absence,r.other_absence AS otherAbsence,r.peer_conflict_at AS peerConflictAt,r.tied,
      CASE WHEN r.reported_cost IS NOT NULL AND r.tied=1 AND r.peer_conflict_at IS NULL AND r.other_absence IS NULL
        THEN ${rules} ELSE '[]' END AS rules
    FROM scope s CROSS JOIN stats LEFT JOIN receipts r ON 1 ORDER BY r.charge_period_start`)
    .bind(observedThrough,connectionId ?? null,...[start,end,exclude?.start ?? end,exclude?.end ?? end].map(date=>date+'T00:00:00.000Z'))
    .all<Receipt>();
  const scope = results[0]!;
  const connection = scope.id === null ? null : {id:scope.id,label:scope.label!};
  const empty = (state:'no_connection'|'ambiguous_scope'|'too_many'):DailyCostEvidenceReport =>
    ({state,connection,rows:[],currencies:[]});
  if (scope.candidates > connectionLimit || scope.total > reportLimit) return empty('too_many');
  if (scope.accounts === 0) return empty('no_connection');
  if (scope.organizationId !== null) return loadGitHubOrganizationCostEvidence(db,{...options,connectionId:scope.organizationId});
  if (!connection || scope.payerCount > 1 || scope.userCount > 1) return empty('ambiguous_scope');
  const user = scope.accountUser;
  if (user !== null && !await verifiedGitHubPersonalPayer(user,scope.accountKey)) return empty('ambiguous_scope');
  const rows:DailyCostReading[] = [];
  let candidate: GitHubCandidate | undefined;
  for (const row of results) {
    const {date,amount,sourceRecordKey,chargeStart,chargeEnd,observedAt} = row;
    if (!date) continue;
    const unavailable = refusal(row);
    if (unavailable || amount===null) {
      if (date === candidateDate && unavailable) candidate = unavailable;
      continue;
    }
    if (date === candidateDate) candidate = {receiptState:amount.startsWith('-') ? 'adjustment' : 'comparable',observedAt};
    const projects:DailyCostReading['projects'] = JSON.parse(row.rules);
    if (projects.length > projectLimit) return empty('too_many');
    rows.push({date,amount,currency:'USD',sourceRecordKey,chargeStart,chargeEnd,observedAt,projects});
  }
  const report:GitHubEvidenceReport = {state:'ready',connection,rows,currencies:scope.total ? ['USD'] : [],
    ...evidenceWindowCurrencies(options.currentStart,results,{fixedCurrency:'USD'})};
  if (options.includeForecastIdentity) report.forecastIdentity = {kind:'personal',payer:scope.accountKey};
  return {...report,candidate};
}
