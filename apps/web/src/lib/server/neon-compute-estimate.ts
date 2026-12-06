import { z } from 'zod';
import { decryptCredentials } from '../../../../../packages/core/src/security.ts';
import { ProviderError, type ProviderErrorCode } from '../../../../../packages/plugin-sdk/src/index.ts';
import { neonComputeWindow, readNeonComputeEvidence } from '../../../../../packages/providers/src/neon-compute-evidence.ts';
import { findProvider } from '../../../../../packages/providers/src/public.ts';
import { findWorkspaceSession } from './auth.ts';
import { reserveReportRead, saveReportDeadline, validReportDeadline } from './manual-report-quota.ts';
import { neonComputeQuote, neonComputeRateEffectiveDate, type NeonComputeQuote } from './neon-compute-quote.ts';

const neon = findProvider('neon')!;
const quotaKey = 'admin:neon-compute-evidence';
const readsPerMinute = 8;
const neonConnection = "c.id = ? AND c.provider_id = 'neon'";
const activeNeonConnection = neonConnection + " AND c.status <> 'paused'";
export const neonComputeQuoteScope = z.strictObject({connectionId:z.uuid()});

type Grant = {
  generation: number;
  encrypted: string;
  retry_not_before: number;
  manualRetrySeconds: number | null;
};
type ReviewError = ProviderErrorCode | 'no_data' | 'incomplete' | 'mixed_period' | 'unsupported_plan' | 'scope_required' |
  'connectionNotFound' | 'credentials_changed' | 'forbidden';
type Failure = {error:ReviewError;status:number;retryAt:number|null};
type Window = NonNullable<ReturnType<typeof neonComputeWindow>>;

function failure(error:ReviewError,status:number,retryAt:number|null = null): Failure {
  return {error,status,retryAt};
}

function activeDeadline(row:Grant,now:Date) {
  const collection = validReportDeadline(row.retry_not_before);
  const manual = validReportDeadline((row.manualRetrySeconds ?? 0) * 1000);
  const deadline = Math.max(collection ?? 0,manual ?? 0);
  return deadline > now.getTime() ? deadline : null;
}

export async function loadNeonComputeEstimate(db:D1Database,id:string) {
  const row = await db.prepare(`SELECT c.id,c.label,(c.status <> 'paused' AND k.connection_id IS NOT NULL) AS active,q.quote
    FROM connections c
    LEFT JOIN credentials k ON k.connection_id = c.id
    LEFT JOIN neon_organization_compute_quotes q ON q.connection_id = c.id AND q.generation = c.generation
      AND c.status <> 'paused' AND k.connection_id IS NOT NULL
    WHERE ${neonConnection}`).bind(id).first<{id:string;label:string;active:0|1;quote:string|null}>();
  return row ? {
    connection:{id:row.id,label:row.label},active:row.active === 1,
    quote:row.quote === null ? null : JSON.parse(row.quote) as NeonComputeQuote
  } : null;
}

export async function runNeonComputeReview(env:Env,id:string,window:Window,
  options:{sessionToken:string|undefined;memberId:string;now:Date;signal:AbortSignal}
): Promise<{quote:NeonComputeQuote} | Failure> {
  const {DB} = env;
  const {now,signal} = options;
  if (window.start < neonComputeRateEffectiveDate) return failure('unsupported_plan',422);

  const deadlinePrefix = quotaKey + ':' + id + ':';
  const loadGrant = () => DB.prepare(`SELECT c.generation,k.encrypted,c.retry_not_before,a.window_start AS manualRetrySeconds
    FROM connections c JOIN credentials k ON k.connection_id = c.id
    LEFT JOIN login_attempts a ON a.key = ? || c.generation WHERE ${activeNeonConnection}`)
    .bind(deadlinePrefix,id).first<Grant>();
  const current = await loadGrant();
  if (!current) return failure('connectionNotFound',404);
  const deadline = activeDeadline(current,now);
  if (deadline !== null) return failure('rate_limited',429,deadline);

  let credentials: Record<string,string>;
  try {
    credentials = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,id,current.encrypted);
  } catch {
    return failure('invalid_credentials',422);
  }

  const checkGrant = async () => {
    if (signal.aborted) return failure('timeout',504);
    const [row,member] = await Promise.all([loadGrant(),findWorkspaceSession(DB,options.sessionToken)]);
    if (!member || member.id !== options.memberId || member.role === 'viewer') return failure('forbidden',403);
    if (!row || row.generation !== current.generation || row.encrypted !== current.encrypted) {
      return failure('credentials_changed',409);
    }
    const deadline = activeDeadline(row,new Date());
    return deadline === null ? null : failure('rate_limited',429,deadline);
  };

  let blocked: Failure | null = null;
  const guardedFetch: typeof fetch = async (input,init) => {
    blocked = await checkGrant();
    if (blocked) throw new ProviderError('unauthorized');
    const retryAt = await reserveReportRead(DB,quotaKey,new Date(),readsPerMinute);
    if (retryAt !== null) {
      blocked = failure('rate_limited',429,retryAt);
      throw new ProviderError('rate_limited');
    }
    const combined = init?.signal ? AbortSignal.any([signal,init.signal]) : signal;
    combined.throwIfAborted();
    return fetch(input,{...init,signal:combined});
  };

  let evidence: Awaited<ReturnType<typeof readNeonComputeEvidence>>;
  try {
    evidence = await readNeonComputeEvidence(neon,credentials,window,now,guardedFetch);
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause;
    const stale = blocked ?? await checkGrant();
    if (stale) return stale;
    const {code} = cause;
    const retryAt = validReportDeadline(cause.retryAt);
    if ((code === 'rate_limited' || code === 'upstream_error') && retryAt !== null && retryAt > Date.now()) {
      await saveReportDeadline(DB,deadlinePrefix + current.generation,retryAt);
    }
    const status = code === 'rate_limited' ? 429 : code === 'timeout' ? 504 : cause.httpStatus === 503 ? 503 :
      code === 'invalid_credentials' || code === 'unauthorized' ? 422 : 502;
    return failure(code,status,retryAt);
  }

  const stale = await checkGrant();
  if (stale) return stale;
  if (evidence.state !== 'ready') return failure(evidence.state,422);
  const quote = neonComputeQuote(evidence,window,new Date().toISOString());
  const saved = await DB.prepare(`INSERT INTO neon_organization_compute_quotes (connection_id,generation,requested_at,quote,cycle_eligible)
    SELECT c.id,c.generation,?,?,1 FROM connections c JOIN credentials k ON k.connection_id = c.id
    WHERE ${activeNeonConnection} AND c.generation = ? AND k.encrypted = ?
    ON CONFLICT(connection_id) DO UPDATE SET
      generation = excluded.generation, requested_at = excluded.requested_at, quote = excluded.quote, cycle_eligible = excluded.cycle_eligible
    WHERE neon_organization_compute_quotes.generation <> excluded.generation OR neon_organization_compute_quotes.requested_at < excluded.requested_at
    RETURNING connection_id`)
    .bind(now.toISOString(),JSON.stringify(quote),id,current.generation,current.encrypted).first();
  if (saved) return {quote};
  const afterSave = await checkGrant();
  if (afterSave) return afterSave;
  const latest = await loadNeonComputeEstimate(DB,id);
  return latest?.quote ? {quote:latest.quote} : failure('credentials_changed',409);
}
