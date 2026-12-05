import { decryptCredentials } from '../../../../../packages/core/src/security.ts';
import { ProviderError, type ProviderErrorCode } from '../../../../../packages/plugin-sdk/src/index.ts';
import {
  readOpenAiCostBreakdown, type OpenAiCostBreakdown, type OpenAiCostGrouping, type OpenAiCostRange
} from '../../../../../packages/providers/openai/cost-breakdown.ts';
import { findProvider } from '../../../../../packages/providers/src/public.ts';
import { reserveReportRead, saveReportDeadline, validReportDeadline } from './manual-report-quota.ts';
import { saveOpenAiCostArchive } from './openai-cost-archive.ts';
import { loadOpenAiSavedCosts, reconcileOpenAiSavedCosts } from './openai-saved-cost-reconciliation.ts';

export { isOpenAiCostGrouping, openAiCostBreakdownMaxDays, openAiCostBreakdownRange } from '../../../../../packages/providers/openai/cost-breakdown.ts';

const openai = findProvider('openai')!;
const throttleKey = 'admin:openai-cost-breakdown';
type ReadError = ProviderErrorCode | 'unavailable' | 'credentialsChanged';
type ReadResult = {report: OpenAiCostBreakdown; savedReconciliation: ReturnType<typeof reconcileOpenAiSavedCosts>;
  archiveState?: Awaited<ReturnType<typeof saveOpenAiCostArchive>>}
  | {error: ReadError; status: number; retryAt: number | null};

function failure(error: ReadError, status: number, retryAt: number | null = null) {
  return {error,status,retryAt};
}

export async function openAiCostConnection(db: D1Database, id: string) {
  const row = await db.prepare(`
    SELECT c.id, c.label, c.status, k.connection_id IS NOT NULL AS hasCredentials
    FROM connections c LEFT JOIN credentials k ON k.connection_id = c.id
    WHERE c.id = ? AND c.provider_id = 'openai'
  `).bind(id).first<{id: string; label: string; status: string; hasCredentials: number}>();
  if (!row) return null;
  const {hasCredentials, ...connection} = row;
  return {connection, available: Boolean(hasCredentials) && connection.status !== 'paused'};
}

export async function runOpenAiCostReport(env: Env, id: string, range: OpenAiCostRange, grouping: OpenAiCostGrouping,
  options: {now: Date; signal?: AbortSignal; fetcher?: typeof fetch; saveArchive?: boolean}): Promise<ReadResult> {
  const {DB} = env;
  const deadlinePrefix = throttleKey + ':' + id + ':';
  const loadConnection = () => DB.prepare(`
    SELECT c.generation, k.encrypted, c.retry_not_before, a.window_start AS manualRetrySeconds
    FROM connections c JOIN credentials k ON k.connection_id = c.id
    LEFT JOIN login_attempts a ON a.key = ? || c.generation
    WHERE c.id = ? AND c.provider_id = 'openai' AND c.status <> 'paused'
  `).bind(deadlinePrefix,id).first<{generation: number; encrypted: string; retry_not_before: number; manualRetrySeconds: number | null}>();
  const current = await loadConnection();
  if (!current) return failure('unavailable',409);
  const activeDeadline = (row: typeof current) => {
    const worker = validReportDeadline(row.retry_not_before);
    const manual = validReportDeadline((row.manualRetrySeconds ?? 0) * 1000);
    const deadline = Math.max(worker ?? 0,manual ?? 0);
    return deadline > options.now.getTime() ? deadline : null;
  };
  const deadline = activeDeadline(current);
  if (deadline !== null) return failure('rate_limited',429,deadline);

  let values: Record<string,string>;
  try {
    values = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,id,current.encrypted);
  } catch {
    return failure('invalid_credentials',422);
  }
  const retryAt = await reserveReportRead(DB,throttleKey,options.now);
  if (retryAt !== null) return failure('rate_limited',429,retryAt);

  const unchanged = (row: Awaited<ReturnType<typeof loadConnection>>): row is typeof current =>
    row !== null && row.generation === current.generation && row.encrypted === current.encrypted;
  let credentialsChanged = false;
  let locallyThrottled = false;
  const guardedFetch: typeof fetch = async (input, init) => {
    const row = await loadConnection();
    if (!unchanged(row)) {
      credentialsChanged = true;
      throw new ProviderError('invalid_credentials');
    }
    const deadline = activeDeadline(row);
    if (deadline !== null) {
      locallyThrottled = true;
      throw new ProviderError('rate_limited',deadline);
    }
    init?.signal?.throwIfAborted();
    return (options.fetcher ?? fetch)(input,init);
  };

  let result: ReadResult;
  try {
    // Capture the ledger before the network reads can overlap a collector revision.
    const saved = await loadOpenAiSavedCosts(DB,id,range,options.now).catch(()=>{
      console.warn('OpenAI saved-cost reconciliation unavailable');
      return null;
    });
    const report = await readOpenAiCostBreakdown(openai,values,range,grouping,{...options,fetcher:guardedFetch});
    if (report.breakdownError) report.breakdownError.retryAt = validReportDeadline(report.breakdownError.retryAt);
    result = {report,savedReconciliation:reconcileOpenAiSavedCosts(report,saved)};
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause;
    const {code} = cause;
    const status = code === 'rate_limited' ? 429 : code === 'timeout' ? 504 :
      code === 'invalid_credentials' || code === 'unauthorized' || code === 'billing_limit' ? 422 : 502;
    result = failure(code,status,validReportDeadline(cause.retryAt));
  }

  if (credentialsChanged || !unchanged(await loadConnection())) return failure('credentialsChanged',409);
  const error = 'report' in result ? result.report.breakdownError : {code:result.error,retryAt:result.retryAt};
  if (!locallyThrottled && error && (error.code === 'rate_limited' || error.code === 'upstream_error') &&
      error.retryAt !== null && error.retryAt > options.now.getTime()) {
    await saveReportDeadline(DB,deadlinePrefix + current.generation,error.retryAt);
  }
  if ('report' in result && options.saveArchive && !options.signal?.aborted) {
    const archiveState = await saveOpenAiCostArchive(DB,id,current,result.report,result.savedReconciliation).catch(()=>{
      console.warn('OpenAI cost archive unavailable');
      return {state:'unavailable'} as const;
    });
    if (!unchanged(await loadConnection())) return failure('credentialsChanged',409);
    return {...result,archiveState};
  }
  return result;
}
