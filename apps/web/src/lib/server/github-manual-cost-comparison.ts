import { connectionLimit } from './connection-limit.ts';
import type { DailyCostEvidenceReport } from './daily-cost-evidence.ts';
import { githubCostAccountCtes, loadGitHubPersonalCostEvidence } from './github-cost-comparison.ts';
import { loadGitHubOrganizationCostEvidence } from './github-organization-cost-comparison.ts';

type Account = {id:string;label:string;status:string;personal:number;organization:number};
type EvidenceOptions = Omit<Parameters<typeof loadGitHubPersonalCostEvidence>[1],'candidateDate'>;

export async function githubCostComparisonConnections(db:D1Database, observedThrough:string, connectionId?:string) {
  const {results} = await db.prepare(`WITH ${githubCostAccountCtes(connectionId !== undefined,true)}
    SELECT size.count AS candidates,a.* FROM (SELECT count(*) AS count FROM candidates) size
    LEFT JOIN accounts a ON a.personal OR a.organization ORDER BY a.label,a.id`)
    .bind(observedThrough,...(connectionId === undefined ? [] : [connectionId]))
    .all<({candidates:number} & Account) | {candidates:number;id:null}>();
  return {tooMany:(results[0]?.candidates ?? 0)>connectionLimit,accounts:results.flatMap(row=>row.id === null ? [] : [row])};
}

export async function githubCostAnalysisScope(db:D1Database,observedThrough:string,connectionId?:string):Promise<
  {state:'selected';connection:Account} | {state:'no_connection'|'ambiguous_scope'|'too_many';connection:null}
> {
  const {tooMany,accounts} = await githubCostComparisonConnections(db,observedThrough,connectionId);
  if (tooMany) return {state:'too_many',connection:null};
  const [selected] = accounts;
  if (!selected) return {state:'no_connection',connection:null};
  if (accounts.length > 1 || (selected.personal && selected.organization)) return {state:'ambiguous_scope',connection:null};
  return {state:'selected',connection:selected};
}

export async function loadGitHubManualCostEvidence(db:D1Database,options:EvidenceOptions):Promise<DailyCostEvidenceReport> {
  const scope = await githubCostAnalysisScope(db,options.observedThrough,options.connectionId);
  if (scope.state !== 'selected') return {...scope,rows:[],currencies:[]};
  const selectedOptions = {...options,connectionId:scope.connection.id};
  return scope.connection.organization ? loadGitHubOrganizationCostEvidence(db,selectedOptions) : loadGitHubPersonalCostEvidence(db,selectedOptions);
}
