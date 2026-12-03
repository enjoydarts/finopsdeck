import { decryptCredentials } from '../../../../../packages/core/src/security.ts';
import { ProviderError, type ProviderErrorCode } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubLoginPattern, isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { githubHistoryFloor } from '../../../../../packages/providers/github/collection.ts';
import { readGitHubRepositoryUsage, type GitHubRepositoryUsageReport } from '../../../../../packages/providers/github/repository-usage.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { findProvider } from '../../../../../packages/providers/src/public.ts';
import { githubReadCredentials } from './github-app.ts';
import { githubOrganizationReportLimit } from './github-organization-cost-comparison.ts';
import { organizationEvidence, verifiedGitHubOrganizationAmount } from './github-organization-cost-coverage.ts';
import { historyDate } from './history.ts';
import { reserveReportRead, saveReportDeadline, validReportDeadline } from './manual-report-quota.ts';

const github=findProvider('github')!;
const throttleKey='admin:github-repository-costs';
type ReadError=ProviderErrorCode|'unavailable'|'unverified'|'receiptChanged'|'credentialsChanged';
type Failure={error:ReadError;status:number;retryAt:number|null};
type Report=GitHubRepositoryUsageReport & {date:string;currency:'USD';observedAt:string};
type Grant={generation:number;version:number;encrypted:string;retry_not_before:number;manualRetrySeconds:number|null};
type Receipt={sourceKey:string;amount:string;observedAt:string};

function failure(error:ReadError,status:number,retryAt:number|null=null):Failure {
  return {error,status,retryAt};
}

export async function githubRepositoryCostConnection(db:D1Database,id:string) {
  const row=await db.prepare(`SELECT c.id,c.label,c.status,
      c.status<>'paused' AND g.reauthorize=0 AND k.connection_id IS NOT NULL AS available
    FROM connections c JOIN outbound_oauth_grants g ON g.connection_id=c.id LEFT JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id='github'`).bind(id).first<{id:string;label:string;status:string;available:number}>();
  if (!row) return null;
  const {available,...connection}=row;
  return {connection,available:Boolean(available)};
}

async function currentReceipt(db:D1Database,id:string,date:string,observedThrough:string,payer:string,accountId:string,
  grant:Grant):Promise<Receipt|null> {
  // Anchor on the latest observation on this connection, including unknown or damaged inputs.
  // The second seek checks all same-payer revisions up through the read, including other connections.
  const {results}=await db.prepare(`WITH anchor AS MATERIALIZED (
      SELECT m.observed_at FROM cost_records m WHERE ${organizationEvidence('m')} AND m.connection_id=?1
        AND m.charge_period_start=?2 AND m.observed_at<=?3
        AND EXISTS (SELECT 1 FROM connections c JOIN credentials k ON k.connection_id=c.id
          JOIN outbound_oauth_grants g ON g.connection_id=c.id WHERE c.id=?1 AND c.provider_id='github' AND c.status<>'paused'
            AND c.generation=?6 AND g.version=?7 AND g.reauthorize=0 AND k.encrypted=?8)
      ORDER BY m.observed_at DESC LIMIT 1
    ), inputs AS MATERIALIZED (
      SELECT m.rowid AS receipt FROM anchor a CROSS JOIN cost_records m
        WHERE ${organizationEvidence('m')} AND m.connection_id=?1 AND m.charge_period_start=?2 AND m.observed_at=a.observed_at
      UNION ALL SELECT p.rowid FROM anchor a CROSS JOIN cost_records p
        WHERE ${organizationEvidence('p')} AND p.billing_account_key=?4 AND p.charge_period_start=?2
          AND p.observed_at BETWEEN a.observed_at AND ?3 AND p.connection_id<>?1
      LIMIT ${githubOrganizationReportLimit+1}
    )
    SELECT m.connection_id=?1 AS own,m.observed_at AS observedAt,
      CASE WHEN ${verifiedGitHubOrganizationAmount('m')} AND m.billing_account_key=?4
        AND ((m.source_record_key->>1)=?5 OR (m.source_record_key->>1) GLOB 'organization/*') THEN m.reported_cost END AS amount,
      CASE WHEN length(CAST(m.source_record_key AS BLOB))<=256 THEN m.source_record_key END AS sourceKey
    FROM inputs i CROSS JOIN cost_records m WHERE m.rowid=i.receipt ORDER BY own DESC,sourceKey`)
    .bind(id,date+'T00:00:00.000Z',observedThrough,payer,'organization-id/'+accountId,grant.generation,grant.version,grant.encrypted)
    .all<{own:number;sourceKey:string|null;observedAt:string;amount:string|null}>();
  const own=results[0];
  if (!own?.own || !own.sourceKey || own.amount===null || results.length>githubOrganizationReportLimit ||
      results.some(row=>row.amount!==own.amount || row.observedAt!==own.observedAt)) return null;
  return {sourceKey:own.sourceKey,amount:own.amount,observedAt:own.observedAt};
}

function activeDeadline(row:Grant,now:Date) {
  const deadline=Math.max(validReportDeadline(row.retry_not_before)??0,validReportDeadline((row.manualRetrySeconds??0)*1000)??0);
  return deadline>now.getTime() ? deadline : null;
}

export async function runGitHubRepositoryCostReport(env:Env,id:string,date:string,
  options:{now:Date;signal?:AbortSignal;fetcher?:typeof fetch;receivedAt?:()=>string}):Promise<{report:Report}|Failure> {
  const {DB}=env;
  const {now,signal}=options;
  if (!historyDate(date) || date<githubHistoryFloor(now.getTime()) || date>=now.toISOString().slice(0,10)) return failure('unavailable',409);
  const deadlinePrefix=throttleKey+':'+id+':';
  const loadGrant=()=>DB.prepare(`SELECT c.generation,k.encrypted,g.version,c.retry_not_before,a.window_start AS manualRetrySeconds
    FROM connections c JOIN credentials k ON k.connection_id=c.id JOIN outbound_oauth_grants g ON g.connection_id=c.id
    LEFT JOIN login_attempts a ON a.key=?||c.generation||':'||g.version
    WHERE c.id=? AND c.provider_id='github' AND c.status<>'paused' AND g.reauthorize=0`).bind(deadlinePrefix,id).first<Grant>();
  const current=await loadGrant();
  if (!current) return failure('unavailable',409);
  const unchanged=(row:Grant|null):row is Grant=>row!==null && row.generation===current.generation &&
    row.version===current.version && row.encrypted===current.encrypted;
  const deadline=activeDeadline(current,now);
  if (deadline!==null) return failure('rate_limited',429,deadline);

  let values:Record<string,string>;
  try {
    values=await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,id,current.encrypted);
  } catch {
    return failure('invalid_credentials',422);
  }
  const {accountId}=values;
  if (values.transport!=='github-app' || !isGitHubOrganizationId(accountId) || !githubLoginPattern.test(values.organization??'')) {
    return failure('invalid_credentials',422);
  }
  const payer=await accountKey('github',accountId);
  const readReceipt=(through:string)=>currentReceipt(DB,id,date,through,payer,accountId,current);
  const receipt=await readReceipt(now.toISOString());
  if (!receipt) return failure('unverified',409);
  if (signal?.aborted) return failure('timeout',504);
  const retryAt=await reserveReportRead(DB,throttleKey,now);
  if (retryAt!==null) return failure('rate_limited',429,retryAt);

  let guardError:Failure|undefined;
  const guardedFetch:typeof fetch=async(input,init)=>{
    const row=await loadGrant();
    if (!unchanged(row)) guardError=failure('credentialsChanged',409);
    else {
      const wait=activeDeadline(row,now);
      if (wait!==null) guardError=failure('rate_limited',429,wait);
    }
    if (guardError) throw new ProviderError('invalid_credentials');
    const combined=signal && init?.signal ? AbortSignal.any([signal,init.signal]) : signal??init?.signal;
    combined?.throwIfAborted();
    return (options.fetcher??fetch)(input,{...init,signal:combined});
  };
  let detail:GitHubRepositoryUsageReport|null=null;
  let error:Failure|undefined;
  try {
    const credentials=await githubReadCredentials(values,guardedFetch);
    detail=await readGitHubRepositoryUsage(github,credentials,date,guardedFetch);
  } catch (cause) {
    if (cause instanceof ProviderError) {
      const {code}=cause;
      const status=code==='rate_limited' ? 429 : code==='timeout' ? 504 :
        code==='invalid_credentials' || code==='unauthorized' ? 422 : 502;
      error=failure(code,status,validReportDeadline(cause.retryAt));
    } else if (cause instanceof DOMException) error=failure('invalid_credentials',422);
    else throw cause;
  }
  if (guardError) return guardError;
  if (!unchanged(await loadGrant())) return failure('credentialsChanged',409);
  if (error) {
    if (error.error==='rate_limited' && error.retryAt!==null && error.retryAt>now.getTime()) {
      await saveReportDeadline(DB,deadlinePrefix+current.generation+':'+current.version,error.retryAt);
    }
    return signal?.aborted ? failure('timeout',504) : error;
  }
  if (signal?.aborted) return failure('timeout',504);
  const checkedAt=options.receivedAt?.()??new Date().toISOString();
  const latest=await readReceipt(checkedAt);
  if (!latest || latest.observedAt!==receipt.observedAt || latest.sourceKey!==receipt.sourceKey || latest.amount!==receipt.amount) {
    return failure('receiptChanged',409);
  }
  if (!detail || detail.total!==receipt.amount) return failure('unverified',409);
  return {report:{...detail,date,currency:'USD',observedAt:receipt.observedAt}};
}
