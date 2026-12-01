import {
  collectProviderHistory, findProvider, ProviderError
} from '../../../../../packages/providers/src/index.ts';
import { object, parseLosslessJson, previousUtcDay, validateCredentials } from '../../../../../packages/plugin-sdk/src/index.ts';
import { decryptCredentials, encryptCredentials } from '../../../../../packages/core/src/security.ts';
import { readBoundedBody } from './request-body.ts';

type KeyResult = 'updated' | 'not_found' | 'denied' | 'throttled' | 'unavailable' | 'different_organization' | 'conflict';
type OrganizationResult = {id: string} | {failure: 'throttled' | 'unavailable' | 'different_organization'};

async function organization(apiKey: string, fetcher: typeof fetch): Promise<OrganizationResult> {
  try {
    const response = await fetcher('https://api.anthropic.com/v1/organizations/me', {
      method: 'GET',
      headers: {'x-api-key':apiKey, 'anthropic-version':'2026-10-21', accept:'application/json'},
      signal: AbortSignal.timeout(8_000), redirect: 'manual', cache: 'no-store', credentials: 'omit'
    });
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
      await response.body?.cancel();
      if (response.status === 429) return {failure:'throttled'};
      if (response.status === 401 || response.status === 403) return {failure:'different_organization'};
      return {failure:'unavailable'};
    }
    const bytes = await readBoundedBody(response, 8192);
    if (!bytes) return {failure:'unavailable'};
    const row = object(parseLosslessJson(new TextDecoder('utf-8', {fatal:true}).decode(bytes), {rejectDuplicateKeys:true}));
    return row.type === 'organization' && typeof row.id === 'string' &&
      /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.id)
      ? {id:row.id.toLowerCase()} : {failure:'unavailable'};
  } catch {
    return {failure:'unavailable'};
  }
}

export async function validateAnthropicKey(apiKey: string, fetcher: typeof fetch = fetch): Promise<'ok'|'denied'|'throttled'|'unavailable'> {
  const provider = findProvider('anthropic')!;
  const values = {apiKey};
  const now = new Date().toISOString();
  try {
    validateCredentials(provider, values);
    const {periodStart} = previousUtcDay(now);
    const read = await collectProviderHistory('anthropic', values, periodStart.slice(0,10), now, fetcher);
    if (!read.error && (read.sources?.filter(source=>source.status !== 'unavailable').length ?? 0) === 2) return 'ok';
    if (read.error === 'rate_limited') return 'throttled';
    return read.error === 'unauthorized' ? 'denied' : 'unavailable';
  } catch (cause) {
    const code = cause instanceof ProviderError ? cause.code : null;
    if (code === 'rate_limited') return 'throttled';
    return code === 'unauthorized' || code === 'invalid_credentials' ? 'denied' : 'unavailable';
  }
}

const existingMeasurements = `(EXISTS (SELECT 1 FROM observations WHERE connection_id=c.id)
  OR EXISTS (SELECT 1 FROM metric_current WHERE connection_id=c.id)
  OR EXISTS (SELECT 1 FROM cost_records WHERE connection_id=c.id))`;

export async function replaceAnthropicKey(env: Env, connectionId: string, apiKey: string,
  fetcher: typeof fetch = fetch): Promise<KeyResult> {
  const db = env.DB;
  const current = await db.prepare(`SELECT c.generation,k.encrypted,${existingMeasurements} AS measured
    FROM connections c JOIN credentials k ON k.connection_id=c.id WHERE c.id=? AND c.provider_id='anthropic'`)
    .bind(connectionId).first<{generation:number;encrypted:string;measured:number}>();
  if (!current) return 'not_found';

  const access = await validateAnthropicKey(apiKey, fetcher);
  if (access !== 'ok') return access;
  let sameOrganization = false;
  if (current.measured) {
    const {apiKey:previous} = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, connectionId, current.encrypted);
    if (!previous) return 'different_organization';
    const [previousOrganization,replacementOrganization] = await Promise.all([organization(previous,fetcher),organization(apiKey,fetcher)]);
    if ('failure' in previousOrganization) return previousOrganization.failure;
    if ('failure' in replacementOrganization) return replacementOrganization.failure;
    if (previousOrganization.id !== replacementOrganization.id) return 'different_organization';
    sameOrganization = true;
  }

  const encrypted = await encryptCredentials(env.DATA_ENCRYPTION_KEY_V1, connectionId, {apiKey});
  const [swap,update] = await db.batch([
    db.prepare(`UPDATE credentials SET encrypted=? WHERE connection_id=? AND encrypted=?
      AND EXISTS (SELECT 1 FROM connections c WHERE c.id=credentials.connection_id AND c.provider_id='anthropic'
        AND c.generation=? AND (?=1 OR NOT ${existingMeasurements}))`)
      .bind(encrypted, connectionId, current.encrypted, current.generation, sameOrganization ? 1 : 0),
    db.prepare(`UPDATE connections SET generation=generation+1,status='pending',last_error=NULL,due_at=?,
      retry_not_before=0,retry_count=0,processing_until=NULL,lease_token=NULL,lease_until=NULL,
      collection_cursor=NULL,collection_started_at=NULL,collection_sources=NULL
      WHERE id=? AND generation=? AND EXISTS (SELECT 1 FROM credentials WHERE connection_id=? AND encrypted=?)`)
      .bind(Date.now(), connectionId, current.generation, connectionId, encrypted)
  ]);
  return swap?.meta.changes && update?.meta.changes ? 'updated' : 'conflict';
}
