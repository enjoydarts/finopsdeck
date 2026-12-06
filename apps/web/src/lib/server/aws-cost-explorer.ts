import { createToken, decryptCredentials, digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import { ProviderError } from '../../../../../packages/plugin-sdk/src/types.ts';
import {
  awsCostExplorerCostPerRequestUsd, awsCostExplorerInput, awsCostExplorerMaxRequests, awsCostExplorerUsageTypeMaxReportBytes,
  readAwsCostExplorer,
  type AwsCostExplorerInput, type AwsCostExplorerReport
} from '../../../../../packages/providers/aws/cost-explorer.ts';
import { findWorkspaceSession } from './auth.ts';
import { validReportDeadline } from './manual-report-quota.ts';

const quoteLifetime = 10 * 60_000;
const runLifetime = 2 * 60_000;
const maxReportBytes = 512 * 1024;
const quoteBudget = ['primary','USD',awsCostExplorerCostPerRequestUsd,awsCostExplorerMaxRequests].join(':');

// Older workers recognize only unprefixed quote budgets and saved-report credential digests.
const usageScopePrefix = 'usage-service-v1:';
const usageTypeScopePrefix = 'usage-service-type-v1:';
const usageQuoteBudget = usageScopePrefix + quoteBudget;
const usageTypeQuoteBudget = usageTypeScopePrefix + quoteBudget;

function scopePrefix(grouping:AwsCostExplorerInput['grouping']):string|null {
  switch (grouping) {
    case 'total':
    case 'service': return '';
    case 'usage-service': return usageScopePrefix;
    case 'usage-service-type': return usageTypeScopePrefix;
    default: return null;
  }
}

type ReadError = 'quoteUnavailable' | 'unavailable' | 'running'
  | 'credentialsChanged' | 'providerFailure' | 'unauthorized' | 'rateLimited' | 'tooLarge' | 'timeout';
type Failure = {error:ReadError;status:number;retryAt?:string};
type SavedReport = AwsCostExplorerReport & {observedAt:string};
type Grant = {generation:number;encrypted:string};
type Quote = AwsCostExplorerInput & {id:string;expiresAt:string};

function failure(error: ReadError, status: number, deadline?: number | null): Failure {
  return {error,status,...(deadline ? {retryAt:new Date(deadline).toISOString()} : {})};
}

async function authorized(db: D1Database, token: unknown) {
  if (!isToken(token)) return null;
  const session = await findWorkspaceSession(db,token);
  return session && session.role !== 'viewer' ? session : null;
}

function activeGrant(db: D1Database, id: string) {
  return db.prepare(`SELECT c.generation,k.encrypted FROM connections c JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id='aws' AND c.status<>'paused'`).bind(id).first<Grant>();
}

async function unavailableQuote(db: D1Database, id: string, now: number): Promise<Failure> {
  const existing = await db.prepare(`SELECT state,running_until AS runningUntil,retry_not_before AS retryAt
    FROM aws_cost_explorer_reports WHERE connection_id=?`).bind(id)
    .first<{state:string;runningUntil:number|null;retryAt:number}>();
  const retryAt = validReportDeadline(existing?.retryAt);
  if (retryAt && retryAt > now) return failure('rateLimited',429,retryAt);
  if (existing?.state === 'running' && (existing.runningUntil ?? 0) > now) return failure('running',409);
  return failure('quoteUnavailable',409);
}

export async function loadAwsCostExplorer(db: D1Database, id: string) {
  const row = await db.prepare(`SELECT c.id,c.label,c.status,k.encrypted,r.report,r.report_credential_fingerprint AS fingerprint
    FROM connections c LEFT JOIN credentials k ON k.connection_id=c.id
    LEFT JOIN aws_cost_explorer_reports r ON r.connection_id=c.id WHERE c.id=? AND c.provider_id='aws'`).bind(id)
    .first<{id:string;label:string;status:string;encrypted:string|null;report:string|null;fingerprint:string|null}>();
  if (!row) return null;
  const {id:connectionId,label,status,encrypted,report,fingerprint} = row;
  let saved: SavedReport | null = null;
  if (report && encrypted && fingerprint) {
    const digest = await digestToken(encrypted);
    if ([digest,usageScopePrefix+digest,usageTypeScopePrefix+digest].includes(fingerprint)) {
      const candidate = JSON.parse(report) as SavedReport | null;
      const prefix = candidate && scopePrefix(candidate.grouping);
      if (prefix !== null && fingerprint === prefix + digest) saved = candidate;
    }
  }
  return {connection:{id:connectionId,label,status},available:!!encrypted && status !== 'paused',report:saved};
}

/** A quote records the range, actor and credential without dispatching any AWS request. */
export async function prepareAwsCostExplorer(db: D1Database, id: string, token: string, input: AwsCostExplorerInput,
  now: Date): Promise<{quote:Quote}|Failure> {
  const [actor,grant] = await Promise.all([authorized(db,token),activeGrant(db,id)]);
  if (!actor) return failure('unauthorized',403);
  if (!grant) return failure('unavailable',409);
  const scope = scopePrefix(input.grouping);
  if (scope === null) return failure('quoteUnavailable',409);
  const usageOnly = scope !== '';
  const quoteId = createToken();
  const expires = now.getTime() + quoteLifetime;
  const [sessionHash,fingerprint] = await Promise.all([digestToken(token),digestToken(grant.encrypted)]);
  const saved = await db.prepare(`INSERT INTO aws_cost_explorer_reports
      (connection_id,quote_id,quote_budget,actor_id,actor_session_hash,generation,credential_fingerprint,start_date,end_date,grouping,usage_only,expires_at,state)
    SELECT c.id,?,?,?,?,?,?,?,?,?,?,?,'prepared' FROM connections c JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id='aws' AND c.status<>'paused' AND c.generation=? AND k.encrypted=?
    ON CONFLICT(connection_id) DO UPDATE SET quote_id=excluded.quote_id,quote_budget=excluded.quote_budget,actor_id=excluded.actor_id,
      actor_session_hash=excluded.actor_session_hash,generation=excluded.generation,credential_fingerprint=excluded.credential_fingerprint,
      start_date=excluded.start_date,end_date=excluded.end_date,grouping=excluded.grouping,usage_only=excluded.usage_only,expires_at=excluded.expires_at,
      state='prepared',running_until=NULL
    WHERE (aws_cost_explorer_reports.state<>'running' OR aws_cost_explorer_reports.running_until<=?)
      AND aws_cost_explorer_reports.retry_not_before<=?
    RETURNING quote_id`).bind(quoteId,scope + quoteBudget,actor.id,sessionHash,grant.generation,fingerprint,
      input.from,input.to,usageOnly ? 'service' : input.grouping,usageOnly ? 1 : 0,expires,
      id,grant.generation,grant.encrypted,now.getTime(),now.getTime()).first();
  if (!saved) return unavailableQuote(db,id,now.getTime());
  return {quote:{...input,id:quoteId,expiresAt:new Date(expires).toISOString()}};
}

function providerFailure(cause: unknown): Failure {
  if (cause instanceof ProviderError) {
    if (cause.code === 'rate_limited') return failure('rateLimited',429,validReportDeadline(cause.retryAt));
    if (cause.code === 'invalid_credentials' || cause.code === 'unauthorized') return failure('unauthorized',422);
    if (cause.code === 'timeout') return failure('timeout',504);
    if (cause.code === 'response_too_large') return failure('tooLarge',422);
  }
  if (cause instanceof DOMException && (cause.name === 'AbortError' || cause.name === 'TimeoutError')) return failure('timeout',504);
  return failure('providerFailure',502);
}

/** Atomically consumes a confirmed quote before signing a paid request. */
export async function confirmAwsCostExplorer(env: Env, id: string, token: string, quoteId: string,
  {now,signal,fetcher=fetch,clock=()=>new Date()}: {now:Date;signal?:AbortSignal;fetcher?:typeof fetch;clock?:()=>Date}
): Promise<{ok:true}|Failure> {
  const {DB} = env;
  if (!isToken(quoteId)) return failure('quoteUnavailable',409);
  if (signal?.aborted) return failure('timeout',504);
  const [actor,grant] = await Promise.all([authorized(DB,token),activeGrant(DB,id)]);
  if (!actor) return failure('unauthorized',403);
  if (!grant) return failure('unavailable',409);
  const [sessionHash,fingerprint] = await Promise.all([digestToken(token),digestToken(grant.encrypted)]);
  const ms = clock().getTime();
  const quote = await DB.prepare(`UPDATE aws_cost_explorer_reports SET state='running',running_until=?1
    WHERE connection_id=?2 AND quote_id=?3 AND actor_id=?4 AND actor_session_hash=?5
      AND generation=?6 AND credential_fingerprint=?7 AND expires_at>?8 AND state='prepared' AND retry_not_before<=?8
      AND ((usage_only=0 AND quote_budget=?10) OR (usage_only=1 AND grouping='service' AND quote_budget IN (?11,?12)))
      AND EXISTS (SELECT 1 FROM connections c JOIN credentials k ON k.connection_id=c.id
        WHERE c.id=?2 AND c.provider_id='aws' AND c.status<>'paused' AND c.generation=?6 AND k.encrypted=?9)
    RETURNING start_date AS fromDate,end_date AS toDate,
      CASE WHEN usage_only=0 THEN grouping WHEN quote_budget=?12 THEN 'usage-service-type' ELSE 'usage-service' END AS grouping`)
    .bind(ms+runLifetime,id,quoteId,actor.id,sessionHash,grant.generation,
      fingerprint,ms,grant.encrypted,quoteBudget,usageQuoteBudget,usageTypeQuoteBudget).first<{fromDate:string;toDate:string;grouping:AwsCostExplorerInput['grouping']}>();
  if (!quote) return unavailableQuote(DB,id,ms);

  const ensureCurrent = async (): Promise<Failure|null> => {
    const [session,active] = await Promise.all([
      authorized(DB,token),
      DB.prepare(`SELECT 1 FROM aws_cost_explorer_reports r JOIN connections c ON c.id=r.connection_id
        JOIN credentials k ON k.connection_id=c.id WHERE r.connection_id=? AND r.quote_id=? AND r.state='running'
        AND r.running_until>? AND c.provider_id='aws' AND c.status<>'paused' AND c.generation=? AND k.encrypted=?`)
        .bind(id,quoteId,clock().getTime(),grant.generation,grant.encrypted).first()
    ]);
    if (!session || session.id !== actor.id) return failure('unauthorized',403);
    return active ? null : failure('credentialsChanged',409);
  };
  const finishFailure = async (reason: Failure) => {
    const deadline = reason.retryAt ? Date.parse(reason.retryAt) : 0;
    await DB.prepare(`UPDATE aws_cost_explorer_reports SET state='failed',running_until=NULL,actor_session_hash=NULL,
      retry_not_before=MAX(retry_not_before,?) WHERE connection_id=? AND quote_id=? AND state='running'`)
      .bind(deadline,id,quoteId).run();
    return reason;
  };
  let guardError: Failure|null = null;
  let report: SavedReport;
  try {
    const credentials = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,id,grant.encrypted);
    const input = awsCostExplorerInput(quote.fromDate,quote.toDate,quote.grouping,now);
    const result = await readAwsCostExplorer(credentials,input,{now,signal,fetcher:async (url,init) => {
      guardError = await ensureCurrent();
      if (guardError) throw new ProviderError('unauthorized');
      signal?.throwIfAborted();
      return fetcher(url,init);
    }});
    report = {...result,observedAt:clock().toISOString()};
  } catch (cause) {
    return finishFailure(guardError ?? providerFailure(cause));
  }
  const changed = await ensureCurrent();
  if (changed) return finishFailure(changed);
  const encoded = JSON.stringify(report);
  const byteLimit=report.grouping==='usage-service-type' ? awsCostExplorerUsageTypeMaxReportBytes : maxReportBytes;
  if (new TextEncoder().encode(encoded).byteLength > byteLimit) return finishFailure(failure('tooLarge',422));
  const reportScope = scopePrefix(report.grouping);
  if (reportScope === null || report.grouping !== quote.grouping) return finishFailure(failure('providerFailure',502));
  const reportFingerprint = reportScope + fingerprint;
  const saved = await DB.prepare(`UPDATE aws_cost_explorer_reports SET state='completed',running_until=NULL,actor_session_hash=NULL,
      retry_not_before=0,report=?1,report_credential_fingerprint=?2
    WHERE connection_id=?3 AND quote_id=?4 AND state='running' AND running_until>?5
      AND EXISTS (SELECT 1 FROM connections c JOIN credentials k ON k.connection_id=c.id
        WHERE c.id=?3 AND c.provider_id='aws' AND c.status<>'paused' AND c.generation=?6 AND k.encrypted=?7)
    RETURNING quote_id`).bind(encoded,reportFingerprint,id,quoteId,clock().getTime(),grant.generation,grant.encrypted).first();
  return saved ? {ok:true} : finishFailure(failure('credentialsChanged',409));
}
