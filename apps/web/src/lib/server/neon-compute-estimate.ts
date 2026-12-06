import { z } from 'zod';
import { decryptCredentials, digestToken, isToken } from '../../../../../packages/core/src/security.ts';
import { ProviderError, type ProviderErrorCode } from '../../../../../packages/plugin-sdk/src/index.ts';
import { neonComputeWindow, readNeonPaidEstimateEvidence, type NeonComputeEvidence, type NeonPaidEstimateEvidence } from '../../../../../packages/providers/src/neon-compute-evidence.ts';
import { findProvider } from '../../../../../packages/providers/src/public.ts';
import { workspaceSessionLookup, workspaceSessionQuery, type WorkspaceSession } from './auth.ts';
import { reserveReportRead, saveReportDeadline, validReportDeadline } from './manual-report-quota.ts';
import { neonComputeQuote, neonComputeRateEffectiveDate, type NeonComputeQuote } from './neon-compute-quote.ts';
import { neonStorageQuote, type NeonStorageQuote } from './neon-storage-quote.ts';
import { neonTransferQuote, type NeonTransferQuote } from './neon-transfer-quote.ts';
export type { NetworkTransferReading, NeonTransferQuote } from './neon-transfer-quote.ts';
export type { NeonStorageComponent, NeonStorageQuote } from './neon-storage-quote.ts';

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

const computeTable = 'neon_organization_compute_quotes';
const storageTable = 'neon_organization_storage_quotes';
const transferTable = 'neon_organization_transfer_quotes';
type EstimateTable = typeof computeTable|typeof storageTable|typeof transferTable;

async function loadEstimate<Quote>(db:D1Database,id:string,table:EstimateTable) {
  const row = await db.prepare(`SELECT c.id,c.label,(c.status <> 'paused' AND k.connection_id IS NOT NULL) AS active,q.quote
    FROM connections c
    LEFT JOIN credentials k ON k.connection_id = c.id
    LEFT JOIN ${table} q ON q.connection_id = c.id AND q.generation = c.generation
      AND c.status <> 'paused' AND k.connection_id IS NOT NULL
    WHERE ${neonConnection}`).bind(id).first<{id:string;label:string;active:0|1;quote:string|null}>();
  return row ? {
    connection:{id:row.id,label:row.label},active:row.active === 1,
    quote:row.quote === null ? null : JSON.parse(row.quote) as Quote
  } : null;
}

export function loadNeonComputeEstimate(db:D1Database,id:string) {
  return loadEstimate<NeonComputeQuote>(db,id,computeTable);
}

export function loadNeonStorageEstimate(db:D1Database,id:string) {
  return loadEstimate<NeonStorageQuote>(db,id,storageTable);
}

export function loadNeonTransferEstimate(db:D1Database,id:string) {
  return loadEstimate<NeonTransferQuote>(db,id,transferTable);
}

type PaidEvidence = Extract<NeonPaidEstimateEvidence, {state:'ready'}>;
type ComputeEvidence = Extract<NeonComputeEvidence, {state:'ready'}>;

function completeCompute(evidence:PaidEvidence):ComputeEvidence|null {
  const projects:ComputeEvidence['projects'] = [];
  for (const project of evidence.projects) {
    const daily:ComputeEvidence['projects'][number]['daily'] = [];
    for (const {date,cuSeconds} of project.daily) {
      if (cuSeconds === null) return null;
      daily.push({date,cuSeconds});
    }
    projects.push({id:project.id,daily});
  }
  return {...evidence,projects};
}

export async function runNeonComputeReview(env:Env,id:string,window:Window,
  options:{sessionToken:string|undefined;memberId:string;now:Date;signal:AbortSignal}
): Promise<{quote:NeonComputeQuote|null} | Failure> {
  const {DB} = env;
  const {now,signal,sessionToken} = options;
  if (!isToken(sessionToken)) return failure('forbidden',403);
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
  const sessionHash = await digestToken(sessionToken);

  const checkGrant = async () => {
    if (signal.aborted) return failure('timeout',504);
    const [row,member] = await Promise.all([loadGrant(),workspaceSessionLookup(DB,sessionHash).first<WorkspaceSession>()]);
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

  let evidence: NeonPaidEstimateEvidence;
  try {
    evidence = await readNeonPaidEstimateEvidence(neon,credentials,window,now,guardedFetch);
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
  const observedAt = new Date().toISOString();
  const compute = completeCompute(evidence);
  const quote = compute && neonComputeQuote(compute,window,observedAt);
  const storage = neonStorageQuote(evidence,window,observedAt);
  const transfer = neonTransferQuote(evidence,window,observedAt);
  if (!quote && !storage && !transfer) return failure('incomplete',422);

  const save = (table:EstimateTable,value:NeonComputeQuote|NeonStorageQuote|NeonTransferQuote) => {
    const cycle = table === computeTable;
    return DB.prepare(`INSERT INTO ${table} (connection_id,generation,requested_at,quote${cycle ? ',cycle_eligible' : ''})
      SELECT c.id,c.generation,?3,?4${cycle ? ',1' : ''} FROM connections c JOIN credentials k ON k.connection_id = c.id
      WHERE c.id=?5 AND c.provider_id='neon' AND c.status<>'paused' AND c.generation=?6 AND k.encrypted=?7
        AND EXISTS (SELECT 1 FROM (${workspaceSessionQuery}) AS actor WHERE actor.id=?8 AND actor.role IN ('admin','owner'))
      ON CONFLICT(connection_id) DO UPDATE SET
        generation = excluded.generation, requested_at = excluded.requested_at, quote = excluded.quote${cycle ? ',cycle_eligible = 1' : ''}
      WHERE ${table}.generation <> excluded.generation OR ${table}.requested_at < excluded.requested_at`)
      .bind(sessionHash,Date.now(),now.toISOString(),JSON.stringify(value),id,current.generation,current.encrypted,options.memberId);
  };
  const writes = [];
  if (quote) writes.push(save(computeTable,quote));
  if (storage) writes.push(save(storageTable,storage));
  if (transfer) writes.push(save(transferTable,transfer));
  const receipts = await DB.batch(writes);
  if (receipts.some(receipt=>receipt.meta.changes > 0)) {
    return {quote:quote && receipts[0]!.meta.changes > 0 ? quote : null};
  }
  // A newer review can win all conditional upserts. Only a newly saved compute quote is scored.
  return await checkGrant() ?? {quote:null};
}
