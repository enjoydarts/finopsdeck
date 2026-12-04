import { decryptCredentials } from '../../../../../packages/core/src/security.ts';
import { ProviderError, type ProviderErrorCode } from '../../../../../packages/plugin-sdk/src/index.ts';
import { readCloudflareBillingEvidence, type CloudflareBillingSource } from '../../../../../packages/providers/cloudflare/billing-evidence.ts';
import { findProvider } from '../../../../../packages/providers/src/public.ts';
import { findWorkspaceSession } from './auth.ts';
import { reserveReportRead, saveReportDeadline, validReportDeadline } from './manual-report-quota.ts';

const cloudflare = findProvider('cloudflare')!;
const quotaKey = 'admin:cloudflare-billing-evidence';
const readsPerMinute = 6;
const activeBillingConnection = "c.id = ? AND c.provider_id = 'cloudflare' AND c.status <> 'paused'";
type Grant = {generation: number; encrypted: string; retry_not_before: number; manualRetrySeconds: number | null};
type ReadError = ProviderErrorCode | 'connectionNotFound' | 'credentialsChanged' | 'forbidden';
type Failure = {error: ReadError; status: number; retryAt: number | null};
type Report = Awaited<ReturnType<typeof readCloudflareBillingEvidence>>;

function failure(error: ReadError, status: number, retryAt: number | null = null): Failure {
  return {error, status, retryAt};
}

function activeDeadline(row: Grant, now: Date) {
  const collection = validReportDeadline(row.retry_not_before);
  const manual = validReportDeadline((row.manualRetrySeconds ?? 0) * 1000);
  const deadline = Math.max(collection ?? 0, manual ?? 0);
  return deadline > now.getTime() ? deadline : null;
}

export function cloudflareBillingConnection(db: D1Database, id: string) {
  return db.prepare(`SELECT c.id, c.label FROM connections c JOIN credentials k ON k.connection_id = c.id
    WHERE ${activeBillingConnection}`).bind(id).first<{id: string; label: string}>();
}

export async function runCloudflareBillingReport(env: Env, id: string, source: CloudflareBillingSource, page: number,
  options: {sessionToken: string | undefined; memberId: string; now: Date; signal: AbortSignal}
): Promise<{report: Report; observedAt: string} | Failure> {
  const {DB} = env;
  const {now, signal} = options;
  const deadlinePrefix = quotaKey + ':' + id + ':';
  const loadGrant = () => DB.prepare(`SELECT c.generation, k.encrypted, c.retry_not_before, a.window_start AS manualRetrySeconds
    FROM connections c JOIN credentials k ON k.connection_id = c.id
    LEFT JOIN login_attempts a ON a.key = ? || c.generation WHERE ${activeBillingConnection}`)
    .bind(deadlinePrefix, id).first<Grant>();
  const current = await loadGrant();
  if (!current) return failure('connectionNotFound', 404);
  const deadline = activeDeadline(current, now);
  if (deadline !== null) return failure('rate_limited', 429, deadline);

  let credentials: Record<string, string>;
  try {
    credentials = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, current.encrypted);
  } catch {
    return failure('invalid_credentials', 422);
  }
  if (signal.aborted) return failure('timeout', 504);
  const retryAt = await reserveReportRead(DB, quotaKey, now, readsPerMinute);
  if (retryAt !== null) return failure('rate_limited', 429, retryAt);

  const checkGrant = async () => {
    const [row, member] = await Promise.all([loadGrant(), findWorkspaceSession(DB, options.sessionToken)]);
    if (!member || member.id !== options.memberId || member.role === 'viewer') return failure('forbidden', 403);
    if (!row || row.generation !== current.generation || row.encrypted !== current.encrypted) {
      return failure('credentialsChanged', 409);
    }
    const deadline = activeDeadline(row, now);
    if (deadline !== null) return failure('rate_limited', 429, deadline);
    return null;
  };

  let blocked: Failure | null = null;
  const guardedFetch: typeof fetch = async (input, init) => {
    blocked = await checkGrant();
    if (blocked) throw new ProviderError('unauthorized');
    const combined = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    combined.throwIfAborted();
    return fetch(input, {...init, signal: combined});
  };

  let result: {report: Report; observedAt: string} | Failure;
  try {
    const report = await readCloudflareBillingEvidence(cloudflare, credentials, source, page, guardedFetch);
    result = {report, observedAt: new Date().toISOString()};
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause;
    const {code} = cause;
    const status = code === 'rate_limited' ? 429 : code === 'timeout' ? 504 :
      code === 'invalid_credentials' || code === 'unauthorized' || code === 'billing_limit' ? 422 : 502;
    result = failure(code, status, validReportDeadline(cause.retryAt));
  }

  // Recheck after the provider request so pauses, revocations and key changes discard stale evidence.
  const stale = blocked ?? await checkGrant();
  if (stale) return stale;
  if ('error' in result && (result.error === 'rate_limited' || result.error === 'upstream_error') &&
      result.retryAt !== null && result.retryAt > now.getTime()) {
    await saveReportDeadline(DB, deadlinePrefix + current.generation, result.retryAt);
  }
  if (signal.aborted) return failure('timeout', 504);
  return result;
}
