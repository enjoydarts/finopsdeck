import { connectionLimit } from './connection-limit.ts';
import type { DailyCostEvidenceReport } from './daily-cost-evidence.ts';
import { githubPersonalAccountEvidence, loadGitHubPersonalCostEvidence } from './github-cost-comparison.ts';
import { githubOrganizationAccountEvidence, loadGitHubOrganizationCostEvidence } from './github-organization-cost-comparison.ts';

type Account = {id:string;label:string;status:string;personal:number;organization:number};
type EvidenceOptions = Omit<Parameters<typeof loadGitHubPersonalCostEvidence>[1],'candidateDate'>;

export async function githubCostComparisonConnections(db:D1Database, observedThrough:string, connectionId?:string) {
  const {results} = await db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT id,label,status FROM connections WHERE provider_id='github' ${connectionId === undefined ? '' : 'AND id=?2'}
      LIMIT ${connectionLimit+1}
    ), size AS (SELECT count(*) AS count FROM candidates), scopes AS MATERIALIZED (
      SELECT c.*,${githubPersonalAccountEvidence('c','?1')} AS personal,
        ${githubOrganizationAccountEvidence('c','?1')} AS organization
      FROM candidates c CROSS JOIN size WHERE size.count<=${connectionLimit}
    ) SELECT size.count AS candidates,s.* FROM size LEFT JOIN scopes s ON s.personal=1 OR s.organization=1
      ORDER BY s.label,s.id`)
    .bind(observedThrough,...(connectionId === undefined ? [] : [connectionId]))
    .all<({candidates:number} & Account) | {candidates:number;id:null}>();
  return {tooMany:(results[0]?.candidates ?? 0)>connectionLimit,accounts:results.flatMap(row=>row.id === null ? [] : [row])};
}

export async function loadGitHubManualCostEvidence(db:D1Database,options:EvidenceOptions):Promise<DailyCostEvidenceReport> {
  const {observedThrough,connectionId} = options;
  const {tooMany,accounts} = await githubCostComparisonConnections(db,observedThrough,connectionId);
  const unavailable = (state:'too_many'|'no_connection'|'ambiguous_scope'):DailyCostEvidenceReport =>
    ({state,connection:null,rows:[],currencies:[]});
  if (tooMany) return unavailable('too_many');
  const [selected] = accounts;
  if (!selected) return unavailable('no_connection');
  if (accounts.length > 1 || (selected.personal && selected.organization)) return unavailable('ambiguous_scope');
  const selectedOptions = {...options,connectionId:selected.id};
  return selected.organization ? loadGitHubOrganizationCostEvidence(db,selectedOptions) : loadGitHubPersonalCostEvidence(db,selectedOptions);
}
