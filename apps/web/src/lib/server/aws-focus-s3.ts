import {createToken,decryptCredentials,digestToken,encryptCredentials,isToken} from '../../../../../packages/core/src/security.ts';
import {
  getAwsFocusS3Object,headAwsFocusS3Object,validAwsFocusS3Object,type AwsFocusS3Head
} from '../../../../../packages/plugin-sdk/src/aws-focus-s3.ts';
import {ProviderError} from '../../../../../packages/plugin-sdk/src/types.ts';
import {findWorkspaceSession,workspaceSessionLookup,type WorkspaceSession} from './auth.ts';
import {awsFocusLimits,parseAwsFocusS3Delivery,parseAwsFocusS3ManifestUri} from './aws-focus-format.ts';
import {createAwsFocusPreview} from './aws-focus-imports.ts';
import {validReportDeadline} from './manual-report-quota.ts';

const quoteLifetime = 10 * 60_000;
const runLifetime = 2 * 60_000;
const maxReadMilliseconds = 90_000;
export const awsFocusS3Budget = {
  region:'us-east-1', requests:2 * (1 + awsFocusLimits.parts),
  bytes:awsFocusLimits.manifestBytes + awsFocusLimits.compressedBytes, usd:'0.0001'
} as const;
const budgetVersion = ['standard-versioned-sse-s3-v1',awsFocusS3Budget.region,awsFocusS3Budget.requests,
  awsFocusS3Budget.bytes,awsFocusS3Budget.usd].join(':');
const scopeContext = (site:string,hash:string) => 'aws-focus-s3:v1:' + site + ':' + hash;

type ErrorCode = 'invalid' | 'unavailable' | 'quoteUnavailable' | 'credentialsChanged' | 'unauthorized' | 'rateLimited'
  | 'timeout' | 'unsupportedObject' | 'limit' | 'providerFailure' | 'deliveryMismatch';
type Failure = {state:'s3Error';error:ErrorCode;status:number;retryAt?:string};

function failure(error:ErrorCode,status:number,deadline?:number|null):Failure {
  return {state:'s3Error',error,status,...(deadline ? {retryAt:new Date(deadline).toISOString()} : {})};
}

async function authorized(db:D1Database,token:unknown) {
  const actor = await findWorkspaceSession(db,token);
  return actor?.role === 'owner' || actor?.role === 'admin' ? actor : null;
}

export async function listAwsFocusS3Connections(db:D1Database) {
  const {results} = await db.prepare(`SELECT c.id,c.label FROM connections c JOIN credentials k ON k.connection_id=c.id
    WHERE c.provider_id='aws' AND c.status<>'paused' ORDER BY c.label COLLATE NOCASE,c.id`).all<{id:string;label:string}>();
  return results;
}

export async function prepareAwsFocusS3Read(env:Env,token:unknown,origin:string,connectionId:string,manifestUri:unknown,
  owner:unknown,now:Date) {
  const selected = parseAwsFocusS3ManifestUri(manifestUri);
  if (typeof manifestUri !== 'string' || typeof owner !== 'string' || !selected ||
      !validAwsFocusS3Object({...selected,owner})) return failure('invalid',400);
  const {DB} = env;
  const actor = await authorized(DB,token);
  if (!actor || !isToken(token)) return failure('unauthorized',403);
  const grant = await DB.prepare(`SELECT c.generation,k.encrypted FROM connections c JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id='aws' AND c.status<>'paused'`).bind(connectionId)
    .first<{generation:number;encrypted:string}>();
  if (!grant) return failure('unavailable',409);

  const id = createToken();
  const [hash,session,fingerprint] = await Promise.all([digestToken(id),digestToken(token),digestToken(grant.encrypted)]);
  const scope = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1,scopeContext(origin,hash),{manifestUri,owner});
  const ms = now.getTime();
  const expires = ms + quoteLifetime;
  const saved = await DB.prepare(`INSERT INTO aws_focus_s3_reads
      (connection_id,quote_hash,budget,scope_cipher,actor_id,session_hash,generation,credential_fingerprint,expires_at)
    SELECT c.id,?,?,?,?,?,?,?,? FROM connections c JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id='aws' AND c.status<>'paused' AND c.generation=? AND k.encrypted=?
    ON CONFLICT(connection_id) DO UPDATE SET quote_hash=excluded.quote_hash,budget=excluded.budget,scope_cipher=excluded.scope_cipher,
      actor_id=excluded.actor_id,session_hash=excluded.session_hash,generation=excluded.generation,
      credential_fingerprint=excluded.credential_fingerprint,expires_at=excluded.expires_at,running_until=NULL
    WHERE (aws_focus_s3_reads.running_until IS NULL OR aws_focus_s3_reads.running_until<=?) AND aws_focus_s3_reads.retry_not_before<=?
    RETURNING quote_hash`).bind(hash,budgetVersion,scope,actor.id,session,grant.generation,fingerprint,expires,connectionId,
      grant.generation,grant.encrypted,ms,ms).first();
  if (!saved) {
    const retry = validReportDeadline(await DB.prepare('SELECT retry_not_before FROM aws_focus_s3_reads WHERE connection_id=?')
      .bind(connectionId).first<number>('retry_not_before'));
    return retry && retry > ms ? failure('rateLimited',429,retry) : failure('unavailable',409);
  }
  return {state:'s3Quote' as const,quote:{id,connectionId,manifestUri,owner,expiresAt:new Date(expires).toISOString()}};
}

function providerFailure(cause:unknown) {
  if (cause instanceof ProviderError) {
    if (cause.code === 'rate_limited') return failure('rateLimited',429,validReportDeadline(cause.retryAt));
    if (cause.code === 'invalid_credentials' || cause.code === 'unauthorized') return failure('unauthorized',422);
    if (cause.code === 'response_too_large') return failure('limit',413);
    if (cause.code === 'invalid_response') return failure('unsupportedObject',422);
    if (cause.code === 'timeout') return failure('timeout',504);
  }
  if (cause instanceof DOMException && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) return failure('timeout',504);
  return failure('providerFailure',502);
}

export async function confirmAwsFocusS3Read(env:Env,token:unknown,origin:string,quote:unknown,
  {signal,fetcher=fetch,clock=()=>new Date()}: {signal?:AbortSignal;fetcher?:typeof fetch;clock?:()=>Date} = {}) {
  const {DB} = env;
  const unavailable = () => failure('quoteUnavailable',409);
  if (!isToken(quote)) return unavailable();
  if (signal?.aborted) return failure('timeout',504);
  const actor = await authorized(DB,token);
  if (!actor || !isToken(token)) return failure('unauthorized',403);
  const [hash,session] = await Promise.all([digestToken(quote),digestToken(token)]);
  const pending = await DB.prepare(`SELECT r.connection_id AS id,r.scope_cipher AS scope,r.generation,
      r.credential_fingerprint AS fingerprint,k.encrypted
    FROM aws_focus_s3_reads r JOIN connections c ON c.id=r.connection_id JOIN credentials k ON k.connection_id=c.id
    WHERE r.quote_hash=? AND r.budget=? AND r.actor_id=? AND r.session_hash=? AND r.expires_at>? AND r.scope_cipher IS NOT NULL
      AND c.provider_id='aws' AND c.status<>'paused' AND c.generation=r.generation`)
    .bind(hash,budgetVersion,actor.id,session,clock().getTime())
    .first<{id:string;scope:string;generation:number;fingerprint:string;encrypted:string}>();
  if (!pending) return unavailable();
  const {id,generation,encrypted,fingerprint} = pending;
  if (await digestToken(encrypted) !== fingerprint) return failure('credentialsChanged',409);
  let scope:Record<string,string>;
  try {
    scope = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,scopeContext(origin,hash),pending.scope);
  } catch {
    return unavailable();
  }
  const selected = parseAwsFocusS3ManifestUri(scope.manifestUri);
  const owner = scope.owner ?? '';
  if (!selected || !validAwsFocusS3Object({...selected,owner})) return unavailable();

  // Consume consent before dispatch. The scope is no longer stored after this claim.
  const ms = clock().getTime();
  const claimed = await DB.prepare(`UPDATE aws_focus_s3_reads SET scope_cipher=NULL,running_until=?1
    WHERE quote_hash=?2 AND budget=?3 AND actor_id=?4 AND session_hash=?5 AND scope_cipher=?6
      AND expires_at>?7 AND retry_not_before<=?7
      AND EXISTS (SELECT 1 FROM connections c JOIN credentials k ON k.connection_id=c.id
        WHERE c.id=aws_focus_s3_reads.connection_id AND c.provider_id='aws' AND c.status<>'paused'
          AND c.generation=?8 AND k.encrypted=?9)
    RETURNING quote_hash`).bind(ms+runLifetime,hash,budgetVersion,actor.id,session,pending.scope,ms,generation,encrypted).first();
  if (!claimed) return unavailable();

  const timeout = AbortSignal.timeout(maxReadMilliseconds);
  const readSignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
  const current = async () => {
    // A batch is one D1 call, keeping a twelve-part read within the Workers Free limit.
    const [authority,run] = await DB.batch<WorkspaceSession>([workspaceSessionLookup(DB,session),DB.prepare(`
      SELECT 1 FROM aws_focus_s3_reads r JOIN connections c ON c.id=r.connection_id
      JOIN credentials k ON k.connection_id=c.id WHERE r.quote_hash=? AND r.running_until>? AND r.session_hash=?
      AND c.provider_id='aws' AND c.status<>'paused' AND c.generation=? AND k.encrypted=?
    `).bind(hash,clock().getTime(),session,generation,encrypted)]);
    const member = authority?.results[0];
    if (member?.id !== actor.id || member.role === 'viewer') return failure('unauthorized',403);
    return run?.results.length ? null : failure('credentialsChanged',409);
  };
  let retryNotBefore = 0;
  let guardError:Failure|null = null;
  const transport = {now:clock,signal:readSignal,fetch:async (url:RequestInfo | URL,init?:RequestInit) => {
    guardError = await current();
    if (guardError) throw new ProviderError('unauthorized');
    readSignal.throwIfAborted();
    init?.signal?.throwIfAborted();
    return fetcher(url,init);
  }};

  try {
    const credentials = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,id,encrypted);
    const manifestObject = {bucket:selected.bucket,key:selected.key,owner};
    const head = await headAwsFocusS3Object(manifestObject,credentials,transport);
    if (head.size > awsFocusLimits.manifestBytes) return failure('limit',413);
    const bytes = await getAwsFocusS3Object(manifestObject,head,credentials,transport);
    let manifest:string;
    try {
      manifest = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
    } catch {
      return failure('deliveryMismatch',422);
    }
    const delivery = parseAwsFocusS3Delivery(manifest,selected);
    if (delivery.state !== 'ready') return delivery.issues.some(issue => issue.code === 'limit')
      ? failure('limit',413) : failure('deliveryMismatch',422);
    const parts:{name:string;object:typeof manifestObject;metadata:AwsFocusS3Head}[] = [];
    let remaining:number = awsFocusLimits.compressedBytes;
    for (const part of delivery.parts) {
      const object = {...part,bucket:selected.bucket,owner};
      const metadata = await headAwsFocusS3Object(object,credentials,transport);
      if (metadata.size > remaining) return failure('limit',413);
      remaining -= metadata.size;
      parts.push({name:part.name,object,metadata});
    }
    const uploads = [];
    for (const {name,object,metadata} of parts) {
      const data = await getAwsFocusS3Object(object,metadata,credentials,transport);
      uploads.push({name,gzip:data.toBase64()});
    }
    const changed = await current();
    if (changed) return changed;
    readSignal.throwIfAborted();
    return await createAwsFocusPreview(DB,env.DATA_ENCRYPTION_KEY_V1,origin,{manifest,parts:uploads},clock().toISOString());
  } catch (cause) {
    const error = guardError ?? providerFailure(cause);
    if (error.error === 'rateLimited') retryNotBefore = error.retryAt ? Date.parse(error.retryAt) : clock().getTime() + 60_000;
    return error;
  } finally {
    await DB.prepare(`UPDATE aws_focus_s3_reads SET running_until=NULL,session_hash=NULL,retry_not_before=MAX(retry_not_before,?)
      WHERE quote_hash=? AND running_until IS NOT NULL`).bind(retryNotBefore,hash).run();
  }
}
