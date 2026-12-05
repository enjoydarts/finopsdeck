import { decryptCredentials, encryptCredentials } from '../../../../../packages/core/src/security.ts';
import { ProviderError, type ProviderErrorCode } from '../../../../../packages/plugin-sdk/src/index.ts';
import { cloudflareBillingSources, readCloudflareBillingEvidence } from '../../../../../packages/providers/cloudflare/billing-evidence.ts';
import { readCloudflareClosedBillingFragment, readCloudflareCurrentBillingCycle } from '../../../../../packages/providers/cloudflare/current-billing-cycle.ts';
import { readCloudflareR2BillingReview, type CloudflareR2BillingReview } from '../../../../../packages/providers/cloudflare/r2-billing-review.ts';
import { isCloudflareRegistrarCursor, readCloudflareRegistrar, type CloudflareRegistrarRegistration } from '../../../../../packages/providers/cloudflare/registrar.ts';
import {
  readCloudflareAccountSubscription, readCloudflareZone, readCloudflareZones, readCloudflareZoneSubscription,
  type CloudflareZone, type CloudflareZoneSubscription
} from '../../../../../packages/providers/cloudflare/zone-subscriptions.ts';
import { findProvider } from '../../../../../packages/providers/src/public.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { loadCloudflareClosingReview, saveCloudflareClosingReview } from './cloudflare-native-cycle-backtest.ts';
import { billingSubscriptionScope } from './cloudflare-cost-evidence.ts';
import { captureCloudflareNativeCycleForecast, loadCloudflareNativeCycleForecast, saveCloudflareNativeCycle,
  type CloudflareNativeCycleForecast } from './cloudflare-native-cycle-forecast.ts';
import { findWorkspaceSession } from './auth.ts';
import {
  openCloudflareZoneReview, sealCloudflareZoneComparison, sealCloudflareZonePage, type CloudflareZoneRequest
} from './cloudflare-zone-review.ts';
import { reserveReportRead, saveReportDeadline, validReportDeadline } from './manual-report-quota.ts';

const cloudflare = findProvider('cloudflare')!;
const quotaKey = 'admin:cloudflare-billing-evidence';
const readsPerMinute = 6;
const registrarPageLifetime = 30 * 60_000;
export const cloudflareAccountReportSources = [...cloudflareBillingSources,'registrar','zones','r2','cycle','cycleOutcome'] as const;
type AccountReportSource = typeof cloudflareAccountReportSources[number];
const activeBillingConnection = "c.id = ? AND c.provider_id = 'cloudflare' AND c.status <> 'paused'";
type Grant = {generation: number; encrypted: string; retry_not_before: number; manualRetrySeconds: number | null};
type ReadError = ProviderErrorCode | 'connectionNotFound' | 'credentialsChanged' | 'forbidden' | 'cloudflareBilling.invalidRequest';
type Failure = {error: ReadError; status: number; retryAt: number | null};
type RegistrarReport = {source:'registrar';page:number;hasNext:boolean;nextPageToken:string|null;rows:CloudflareRegistrarRegistration[]};
type ZoneReport = {source:'zones';page:number;hasNext:boolean;rows:CloudflareZone[];zoneToken:string|null}
  | {source:'zoneSubscription';page:number;zone:CloudflareZone;subscription:CloudflareZoneSubscription|null;comparisonToken:string|null}
  | {source:'zoneComparison';page:number;zoneName:string;subscriptionId:string;subscription:CloudflareZoneSubscription|null};
type R2Report = {source:'r2';page:1;review:CloudflareR2BillingReview};
type CycleReport = {source:'cycle';page:1;cycle:CloudflareNativeCycleForecast}
  | {source:'cycleOutcome';page:1;cycle:CloudflareNativeCycleForecast};
type Report = Awaited<ReturnType<typeof readCloudflareBillingEvidence>> | RegistrarReport | ZoneReport | R2Report | CycleReport;
type RegistrarPageScope = {connectionId:string;generation:number;memberId:string};

function failure(error: ReadError, status: number, retryAt: number | null = null): Failure {
  return {error, status, retryAt};
}

function activeDeadline(row: Grant, now: Date) {
  const collection = validReportDeadline(row.retry_not_before);
  const manual = validReportDeadline((row.manualRetrySeconds ?? 0) * 1000);
  const deadline = Math.max(collection ?? 0, manual ?? 0);
  return deadline > now.getTime() ? deadline : null;
}

function registrarPageContext({connectionId,generation,memberId}: RegistrarPageScope) {
  return 'cloudflare-registrar-page:' + JSON.stringify([connectionId,generation,memberId]);
}

export function isRegistrarPageToken(value:unknown):value is string {
  return typeof value === 'string' && value.length <= 900 && /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(value);
}

export function sealRegistrarPageToken(key:string,scope:RegistrarPageScope,page:number,cursor:string,now:Date) {
  return encryptCredentials(key,registrarPageContext(scope),{
    page:String(page),cursor,expires:String(now.getTime()+registrarPageLifetime)
  });
}

export async function openRegistrarPageToken(key:string,scope:RegistrarPageScope,page:number,token:unknown,now:Date):Promise<string|null> {
  if (!isRegistrarPageToken(token) || !Number.isSafeInteger(page) || page < 2) return null;
  try {
    const state = await decryptCredentials(key,registrarPageContext(scope),token);
    const expires = Number(state.expires);
    return state.page === String(page) && Number.isSafeInteger(expires) && expires > now.getTime() &&
      isCloudflareRegistrarCursor(state.cursor) ? state.cursor : null;
  } catch {
    return null;
  }
}

export function cloudflareBillingConnection(db: D1Database, id: string) {
  return db.prepare(`SELECT c.id, c.label FROM connections c JOIN credentials k ON k.connection_id = c.id
    WHERE ${activeBillingConnection}`).bind(id).first<{id: string; label: string}>();
}

export async function runCloudflareBillingReport(env: Env, id: string, source: AccountReportSource, page: number,
  options: {sessionToken:string|undefined;memberId:string;now:Date;signal:AbortSignal;cursor?:string;zoneRequest?:CloudflareZoneRequest}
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
  const registrarScope = {connectionId:id,generation:current.generation,memberId:options.memberId};
  const zoneScope = {...registrarScope,encrypted:current.encrypted,page};
  let registrarCursor: string | undefined;
  if (source === 'registrar' && page > 1) {
    const cursor = await openRegistrarPageToken(env.DATA_ENCRYPTION_KEY_V1,registrarScope,page,options.cursor,now);
    if (cursor === null) return failure('unsupported_cursor',400);
    registrarCursor = cursor;
  }
  const zoneSelection = options.zoneRequest && await openCloudflareZoneReview(
    env.DATA_ENCRYPTION_KEY_V1,zoneScope,options.zoneRequest,now);
  if (zoneSelection === null) return failure('unsupported_cursor',400);
  const deadline = activeDeadline(current, now);
  if (deadline !== null) return failure('rate_limited', 429, deadline);

  let credentials: Record<string, string>;
  try {
    credentials = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, id, current.encrypted);
  } catch {
    return failure('invalid_credentials', 422);
  }
  if (signal.aborted) return failure('timeout', 504);

  const checkGrant = async () => {
    const [row, member] = await Promise.all([loadGrant(), findWorkspaceSession(DB, options.sessionToken)]);
    if (!member || member.id !== options.memberId || member.role === 'viewer') return failure('forbidden', 403);
    if (!row || row.generation !== current.generation || row.encrypted !== current.encrypted) {
      return failure('credentialsChanged', 409);
    }
    const deadline = activeDeadline(row, new Date());
    if (deadline !== null) return failure('rate_limited', 429, deadline);
    return null;
  };

  let blocked: Failure | null = null;
  const guardedFetch: typeof fetch = async (input, init) => {
    const retryAt = await reserveReportRead(DB, quotaKey, new Date(), readsPerMinute);
    if (retryAt !== null) {
      blocked = failure('rate_limited',429,retryAt);
      throw new ProviderError('rate_limited');
    }
    blocked = await checkGrant();
    if (blocked) throw new ProviderError('unauthorized');
    const combined = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    combined.throwIfAborted();
    return fetch(input, {...init, signal: combined});
  };

  let result: {report: Report; observedAt: string} | Failure | null = null;
  let reportedCycle: Awaited<ReturnType<typeof readCloudflareCurrentBillingCycle>> | undefined;
  let closing: {term:NonNullable<Awaited<ReturnType<typeof loadCloudflareClosingReview>>>;
    amounts:Awaited<ReturnType<typeof readCloudflareClosedBillingFragment>>} | undefined;
  try {
    if (source === 'registrar') {
      const {rows,nextCursor} = await readCloudflareRegistrar(cloudflare,credentials,registrarCursor,guardedFetch);
      const received = new Date();
      const nextPageToken = nextCursor === null ? null : await sealRegistrarPageToken(
        env.DATA_ENCRYPTION_KEY_V1,registrarScope,page + 1,nextCursor,received);
      result = {report:{source,page,rows,hasNext:nextPageToken !== null,nextPageToken},observedAt:received.toISOString()};
    } else if (source === 'zones') {
      let report:ZoneReport;
      if (zoneSelection?.operation === 'readZone') {
        const zone = await readCloudflareZone(cloudflare,credentials,zoneSelection.zoneId,guardedFetch);
        const subscription = await readCloudflareZoneSubscription(cloudflare,credentials,zone.id,guardedFetch);
        const comparisonToken = subscription?.id ? await sealCloudflareZoneComparison(env.DATA_ENCRYPTION_KEY_V1,zoneScope,{
          zoneName:zone.name,subscriptionId:subscription.id
        },new Date()) : null;
        report = {source:'zoneSubscription',page,zone,subscription,comparisonToken};
      } else if (zoneSelection?.operation === 'compareZone') {
        const {zoneName,subscriptionId} = zoneSelection;
        const subscription = await readCloudflareAccountSubscription(cloudflare,credentials,subscriptionId,guardedFetch);
        report = {source:'zoneComparison',page,zoneName,subscriptionId,subscription};
      } else {
        const {rows,hasNext} = await readCloudflareZones(cloudflare,credentials,page,guardedFetch);
        const zoneToken = rows.length ? await sealCloudflareZonePage(
          env.DATA_ENCRYPTION_KEY_V1,zoneScope,rows.map(row=>row.id),new Date()) : null;
        report = {source,page,hasNext,rows,zoneToken};
      }
      result = {report,observedAt:new Date().toISOString()};
    } else if (source === 'cycle') {
      reportedCycle = await readCloudflareCurrentBillingCycle(cloudflare,credentials,now,guardedFetch);
    } else if (source === 'cycleOutcome') {
      const term = await loadCloudflareClosingReview(DB,id,now,current);
      if (!term || !credentials.accountId || await accountKey('cloudflare',credentials.accountId.toLowerCase()) !== term.payerKey) {
        return failure('cloudflareBilling.invalidRequest',400);
      }
      const amounts = await readCloudflareClosedBillingFragment(cloudflare,credentials,term,now,
        async ids=>await billingSubscriptionScope(ids)===term.subscriptionScope,guardedFetch);
      closing = {term,amounts};
    } else if (source === 'r2') {
      const review = await readCloudflareR2BillingReview(cloudflare,credentials,now,guardedFetch);
      result = {report:{source,page:1,review},observedAt:new Date().toISOString()};
    } else {
      const report = await readCloudflareBillingEvidence(cloudflare, credentials, source, page, guardedFetch);
      result = {report, observedAt: new Date().toISOString()};
    }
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
  if (result && 'error' in result && (result.error === 'rate_limited' || result.error === 'upstream_error') &&
      result.retryAt !== null && result.retryAt > Date.now()) {
    await saveReportDeadline(DB, deadlinePrefix + current.generation, result.retryAt);
  }
  if (signal.aborted) return failure('timeout', 504);
  if (reportedCycle || closing) {
    const received = new Date();
    if (reportedCycle) {
      await saveCloudflareNativeCycle(DB,id,current,credentials.accountId!,reportedCycle,received.toISOString());
      await captureCloudflareNativeCycleForecast(DB,{connectionId:id,generation:current.generation},received,current)
        .catch(()=>console.warn('cloudflare_native_forecast_capture_failed'));
    } else if (closing) {
      await saveCloudflareClosingReview(DB,id,current,closing.term,closing.amounts,received.toISOString());
    }
    const cycle = await loadCloudflareNativeCycleForecast(DB,received,id,current);
    const afterCache = await checkGrant();
    if (afterCache) return afterCache;
    if (!cycle) return failure('credentialsChanged',409);
    return {report:{source:closing ? 'cycleOutcome' : 'cycle',page:1,cycle},observedAt:closing ? received.toISOString() : cycle.checkedAt};
  }
  return result ?? failure('invalid_response',502);
}
