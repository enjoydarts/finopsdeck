import { isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { evidenceWindowCurrencies, loadDailyProjectRules, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import { activeGitHubOrganizationLedgerDay, githubOrganizationAbsence, githubOrganizationMarkerKey, organizationEvidence,
  verifiedGitHubOrganizationAmount } from './github-organization-cost-coverage.ts';

export const githubOrganizationReportLimit = 512;
const reportLimit = githubOrganizationReportLimit;

export function githubOrganizationAccountEvidence(connection:string,observedThrough:string) {
  return `EXISTS (SELECT 1 FROM cost_records org WHERE org.connection_id=${connection}.id
    AND ${organizationEvidence('org')} AND org.observed_at<=${observedThrough}
    AND (${verifiedGitHubOrganizationAmount('org')} OR ${githubOrganizationAbsence('org')}))`;
}

export type GitHubEvidenceReport = DailyCostEvidenceReport & {
  forecastIdentity?:{kind:'personal'|'organization';payer:string|null};
};

type Window = {start:string;end:string};
type Options = Window & {connectionId:string; observedThrough:string; exclude?:Window; currentStart?:string; includeProjects?:boolean; includeForecastIdentity?:boolean; candidateDate?:string};

type Candidate = {receiptState:'comparable'|'adjustment'|'missing'|'empty'|'partial'|'conflicting'|'unverified';observedAt:string|null};

type Receipt = {
  id:string;label:string;total:number;payer:string|null;resource:string|null;
  date:string|null;chargeStart:string;chargeEnd:string;observedAt:string;sourceRecordKey:string;
  amount:string|null;damagedLatest:number;
  candidateTotal?:number|null;candidateState?:Candidate['receiptState']|null;candidateAt?:string|null;
};

function includedWindows({start,end,exclude}:Options):Window[] {
  if (!exclude || exclude.start>=exclude.end || exclude.end<=start || exclude.start>=end) return [{start,end}];
  return [{start,end:exclude.start},{start:exclude.end,end}].filter(window => window.start<window.end);
}

// Bounded by the selected connection's candidate receipt. Payer-only days supply no anchor.
// Use the same amount and absence predicates as the ledger's current-revision check.
export function githubOrganizationCandidateInputsCtes(date:string,observedThrough:string) {
  return `candidate_anchor AS MATERIALIZED (
    SELECT m.billing_account_key,m.observed_at FROM checked c CROSS JOIN cost_records m
    WHERE m.rowid=c.receipt AND substr(m.charge_period_start,1,10)=${date}
    ORDER BY m.observed_at DESC LIMIT 1
  ), candidate_inputs AS MATERIALIZED (
    SELECT p.rowid AS receipt FROM candidate_anchor a CROSS JOIN cost_records p
    WHERE ${organizationEvidence('p')} AND p.billing_account_key=a.billing_account_key
      AND p.charge_period_start=${date}||'T00:00:00.000Z' AND p.observed_at BETWEEN a.observed_at AND ${observedThrough}
    LIMIT ${reportLimit+1}
  )`;
}

function candidateCtes(date:string) {
  return `, ${githubOrganizationCandidateInputsCtes(date,'?2')}, candidate_evidence AS MATERIALIZED (
    SELECT p.observed_at,CASE WHEN ${verifiedGitHubOrganizationAmount('p')} THEN p.reported_cost END AS amount,
      CASE WHEN ${githubOrganizationAbsence('p')} THEN CASE
        WHEN p.source_record_key=${githubOrganizationMarkerKey('p',true)} THEN 'conflicting'
        WHEN p.completeness='partial' THEN 'partial' ELSE 'empty' END END AS marker
    FROM candidate_inputs i CROSS JOIN cost_records p WHERE p.rowid=i.receipt
  ), candidate_latest AS (
    SELECT observed_at,CASE WHEN max(marker='conflicting') OR count(DISTINCT amount)>1 THEN 'conflicting'
      WHEN max(marker='partial') THEN 'partial' WHEN max(marker='empty') THEN 'empty' ELSE 'unverified' END AS state
    FROM candidate_evidence WHERE amount IS NOT NULL OR marker IS NOT NULL
    GROUP BY observed_at ORDER BY observed_at DESC LIMIT 1
  ), candidate AS (
    SELECT (SELECT count(*) FROM candidate_inputs) AS candidateTotal,coalesce(l.state,'unverified') AS candidateState,
      coalesce(l.observed_at,CASE WHEN a.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',a.observed_at,'+0 days')
        AND a.observed_at>=strftime('%Y-%m-%dT00:00:00.000Z',${date},'+1 day') THEN a.observed_at END) AS candidateAt
    FROM candidate_anchor a LEFT JOIN candidate_latest l ON 1
  )`;
}

export function githubOrganizationWindowReceiptsCtes(ranges:readonly Window[],observedThrough:string) {
  // The compound LIMIT applies to both index seeks together. Classify rows, look up peers and
  // load allocation history only after establishing the selected connection's input bound.
  const seeks=ranges.map(({start,end})=>`SELECT m.rowid AS receipt FROM scope s CROSS JOIN cost_records m
    WHERE m.connection_id=s.id AND ${organizationEvidence('m')} AND m.observed_at<=${observedThrough}
      AND m.charge_period_start>=${start} AND m.charge_period_start<${end}`);
  return `inputs AS MATERIALIZED (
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
        CASE WHEN c.kind='money' AND m.observed_at=c.latest AND ${activeGitHubOrganizationLedgerDay(observedThrough,'m')}
          THEN m.reported_cost END AS amount
      FROM checked c CROSS JOIN cost_records m WHERE m.rowid=c.receipt
    )`;
}

export async function loadGitHubOrganizationCostEvidence(db:D1Database,options:Options):Promise<GitHubEvidenceReport & {candidate?:Candidate}> {
  const {connectionId,observedThrough,includeProjects,candidateDate}=options;
  const windows=includedWindows(options);
  const candidateBind=candidateDate===undefined ? null : `?${3+2*windows.length}`;
  const {results}=await db.prepare(`WITH scope AS MATERIALIZED (
      SELECT c.id,c.label FROM connections c WHERE c.id=?1 AND c.provider_id='github'
        AND ${githubOrganizationAccountEvidence('c','?2')}
    ), ${githubOrganizationWindowReceiptsCtes(windows.map((_,i)=>({start:`?${3+2*i}`,end:`?${4+2*i}`})),'?2')}
    ${candidateBind ? candidateCtes(candidateBind) : ''}
    SELECT s.id,s.label,stats.total,r.*${candidateBind ? ', d.*' : ''} FROM scope s CROSS JOIN stats LEFT JOIN receipts r ON 1
    ${candidateBind ? 'LEFT JOIN candidate d ON 1' : ''} ORDER BY r.date`)
    .bind(connectionId,observedThrough,...windows.flatMap(({start,end})=>[start,end].map(d=>d+'T00:00:00.000Z')),
      ...(candidateDate===undefined ? [] : [candidateDate]))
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

  if ((first.candidateTotal ?? 0)>reportLimit) return unavailable('too_many');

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
  const report:GitHubEvidenceReport={state:'ready',connection,rows,currencies:['USD'],
    ...evidenceWindowCurrencies(options.currentStart,results,{fixedCurrency:'USD',implicitCurrentCurrency:'USD'})};
  if (options.includeForecastIdentity) report.forecastIdentity={kind:'organization',payer: [...payers][0] ?? null};
  if (candidateDate===undefined) return report;
  const eligible=rows.find(row=>row.date===candidateDate);
  if (eligible) {
    const receiptState=eligible.amount.startsWith('-') ? 'adjustment' : 'comparable';
    return {...report,candidate:{receiptState,observedAt:eligible.observedAt}};
  }
  return {...report,candidate:{receiptState:first.candidateState ?? 'missing',observedAt:first.candidateAt ?? null}};
}
