import { decryptCredentials, encryptCredentials } from '../../../../../packages/core/src/security.ts';
import { ProviderError } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubAccountIdPattern, githubLoginPattern } from '../../../../../packages/providers/github/billing.ts';
import { validateGitHubPersonal } from '../../../../../packages/providers/github/collection.ts';
import { findProvider } from '../../../../../packages/providers/src/catalog.ts';

export const githubPersonalTokenErrors = {
  denied: {status:403, error:'connections.githubPersonalReportingAccess'},
  throttled: {status:429, error:'connections.failedRateLimit'},
  unavailable: {status:502, error:'connections.failedUpstream'}
} as const;

export async function verifyGitHubPersonalToken(values: Record<string,string>, fetcher: typeof fetch = fetch,
  asOf = new Date().toISOString()) {
  try {
    const credentials = await validateGitHubPersonal(findProvider('github')!,values,asOf,fetcher);
    return {status:'ok',credentials} as const;
  } catch (cause) {
    if (cause instanceof ProviderError) {
      if (cause.code === 'rate_limited') return {status:'throttled'} as const;
      if (cause.code === 'unauthorized' || cause.code === 'invalid_credentials') {
        return {status:'denied'} as const;
      }
    }
    return {status:'unavailable'} as const;
  }
}

function personalIdentity(values: Record<string,string>) {
  const {username,githubUserId,organization} = values;
  return username && githubLoginPattern.test(username) && githubUserId && githubAccountIdPattern.test(githubUserId) && !organization
    ? {username,githubUserId} : null;
}

export async function githubPersonalLogin(env: Env, connectionId: string) {
  const encrypted = await env.DB.prepare('SELECT encrypted FROM credentials WHERE connection_id=?')
    .bind(connectionId).first<string>('encrypted');
  if (!encrypted) return null;
  const values = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,connectionId,encrypted).catch(() => null);
  return values ? personalIdentity(values)?.username ?? null : null;
}

export async function replaceGitHubPersonalToken(env: Env, connectionId: string, apiKey: string, fetcher: typeof fetch = fetch,
  asOf = new Date().toISOString()) {
  const db = env.DB;
  const current = await db.prepare(`SELECT c.generation,k.encrypted FROM connections c
    JOIN credentials k ON k.connection_id=c.id WHERE c.id=? AND c.provider_id='github'`)
    .bind(connectionId).first<{generation:number;encrypted:string}>();
  if (!current) return 'not_found';
  const identity = personalIdentity(await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1,connectionId,current.encrypted));
  if (!identity) return 'not_found';

  const access = await verifyGitHubPersonalToken({...identity,apiKey},fetcher,asOf);
  if (access.status !== 'ok') return access.status;
  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1,connectionId,access.credentials);
  const [swap,update] = await db.batch([
    db.prepare(`UPDATE credentials SET encrypted=? WHERE connection_id=? AND encrypted=?
      AND EXISTS (SELECT 1 FROM connections c WHERE c.id=credentials.connection_id AND c.generation=? AND c.provider_id='github')`)
      .bind(encrypted,connectionId,current.encrypted,current.generation),
    db.prepare(`UPDATE connections SET generation=generation+1,status=CASE WHEN status='paused' THEN status ELSE 'pending' END,
      last_error=NULL,due_at=?,retry_not_before=0,retry_count=0,processing_until=NULL,lease_token=NULL,lease_until=NULL,
      collection_cursor=NULL,collection_started_at=NULL,collection_sources=NULL
      WHERE id=? AND generation=? AND EXISTS (SELECT 1 FROM credentials WHERE connection_id=? AND encrypted=?)`)
      .bind(Date.now(),connectionId,current.generation,connectionId,encrypted)
  ]);
  return swap?.meta.changes && update?.meta.changes ? 'updated' : 'conflict';
}
