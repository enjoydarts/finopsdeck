import { isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { loadDailyProjectRules, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import { activeGitHubOrganizationLedgerDay, githubOrganizationAbsence, organizationEvidence,
  verifiedGitHubOrganizationAmount } from './github-organization-cost-coverage.ts';

const reportLimit = 512;

export function githubOrganizationAccountEvidence(connection:string,observedThrough:string) {
  return `EXISTS (SELECT 1 FROM cost_records org WHERE org.connection_id=${connection}.id
    AND ${organizationEvidence('org')} AND org.observed_at<=${observedThrough}
    AND (${verifiedGitHubOrganizationAmount('org')} OR ${githubOrganizationAbsence('org')}))`;
}

type Window = {start:string;end:string};
type Options = Window & {connectionId:string; observedThrough:string; exclude?:Window; includeProjects?:boolean};

type Receipt = {
  id:string;label:string;total:number;payer:string|null;resource:string|null;
  date:string|null;chargeStart:string;chargeEnd:string;observedAt:string;sourceRecordKey:string;
  amount:string|null;damagedLatest:number;
};

function includedWindows({start,end,exclude}:Options):Window[] {
  if (!exclude || exclude.start>=exclude.end || exclude.end<=start || exclude.start>=end) return [{start,end}];
  return [{start,end:exclude.start},{start:exclude.end,end}].filter(window => window.start<window.end);
}

export async function loadGitHubOrganizationCostEvidence(db:D1Database,options:Options):Promise<DailyCostEvidenceReport> {
  const {connectionId,observedThrough,includeProjects}=options;
  const windows=includedWindows(options);
  // The compound LIMIT applies to both index seeks together. Classify rows, look up peers and
  // load allocation history only after establishing the selected connection's input bound.
  const seeks=windows.map((_,index)=>`SELECT m.rowid AS receipt FROM scope s CROSS JOIN cost_records m
    WHERE m.connection_id=s.id AND ${organizationEvidence('m')} AND m.observed_at<=?2
      AND m.charge_period_start>=?${3+2*index} AND m.charge_period_start<?${4+2*index}`);
  const {results}=await db.prepare(`WITH scope AS MATERIALIZED (
      SELECT c.id,c.label FROM connections c WHERE c.id=?1 AND c.provider_id='github'
        AND ${githubOrganizationAccountEvidence('c','?2')}
    ), inputs AS MATERIALIZED (
      ${seeks.join(' UNION ALL ') || 'SELECT NULL AS receipt WHERE 0'} LIMIT ${reportLimit+1}
    ), stats AS MATERIALIZED (SELECT count(*) AS total FROM inputs),
    checked AS MATERIALIZED (
      SELECT m.rowid AS receipt,
        CASE WHEN ${verifiedGitHubOrganizationAmount('m')} THEN 'money'
          WHEN ${githubOrganizationAbsence('m')} THEN 'absence' END AS kind,
        max(m.observed_at) OVER (PARTITION BY m.charge_period_start) AS latest
      FROM stats CROSS JOIN inputs i CROSS JOIN cost_records m WHERE stats.total<=${reportLimit} AND m.rowid=i.receipt
    ), receipts AS (
      SELECT substr(m.charge_period_start,1,10) AS date,
        CASE WHEN c.kind='money' THEN m.charge_period_start END AS chargeStart,
        CASE WHEN c.kind='money' THEN m.charge_period_end END AS chargeEnd,
        CASE WHEN c.kind='money' THEN m.observed_at END AS observedAt,
        CASE WHEN c.kind='money' THEN m.source_record_key END AS sourceRecordKey,
        CASE WHEN length(CAST(m.billing_account_key AS BLOB))=64 THEN m.billing_account_key END AS payer,
        CASE c.kind WHEN 'money' THEN m.source_record_key ->> 1 WHEN 'absence' THEN m.resource_id END AS resource,
        c.kind IS NULL AND m.observed_at=c.latest AS damagedLatest,
        CASE WHEN c.kind='money' AND m.observed_at=c.latest AND ${activeGitHubOrganizationLedgerDay('?2','m')}
          THEN m.reported_cost END AS amount
      FROM checked c CROSS JOIN cost_records m WHERE m.rowid=c.receipt
    )
    SELECT s.id,s.label,stats.total,r.* FROM scope s CROSS JOIN stats LEFT JOIN receipts r ON 1 ORDER BY r.date`)
    .bind(connectionId,observedThrough,...windows.flatMap(({start,end})=>[start,end].map(d=>d+'T00:00:00.000Z')))
    .all<Receipt>();
  const first=results[0];
  const connection=first ? {id:first.id,label:first.label} : null;
  const unavailable=(state:'no_connection'|'ambiguous_scope'|'too_many'):DailyCostEvidenceReport =>
    ({state,connection,rows:[],currencies:[]});
  if (!first || !connection) return unavailable('no_connection');
  if (first.total>reportLimit) return unavailable('too_many');

  const payers=new Set<string>(), numericIds=new Set<string>(), damaged=new Set<string>();
  for (const row of results) {
    if (row.payer!==null) payers.add(row.payer);
    if (row.resource?.startsWith('organization-id/')) numericIds.add(row.resource.slice('organization-id/'.length));
    if (row.date && row.damagedLatest) damaged.add(row.date);
  }
  if (payers.size>1 || numericIds.size>1) return unavailable('ambiguous_scope');
  // Pre-migration App keys contain the login plus the payer hash. Only numeric keys and
  // absence markers carry an organization ID that can be independently hashed.
  for (const id of numericIds) {
    if (!isGitHubOrganizationId(id) || !payers.has(await accountKey('github',id))) return unavailable('ambiguous_scope');
  }

  const rows:DailyCostReading[]=[];
  for (const {date,amount,sourceRecordKey,chargeStart,chargeEnd,observedAt} of results) {
    if (date && amount!==null && !damaged.has(date)) {
      rows.push({date,amount,currency:'USD',sourceRecordKey,chargeStart,chargeEnd,observedAt,projects:[]});
    }
  }
  if (includeProjects && rows.length) {
    const projects=await loadDailyProjectRules(db,connectionId,rows);
    for (const row of rows) {
      const rules=projects.get(row.chargeEnd);
      if (!rules) return unavailable('too_many');
      row.projects=rules;
    }
  }
  return {state:'ready',connection,rows,currencies:['USD']};
}
