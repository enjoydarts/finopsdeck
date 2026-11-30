import {
  collectHetznerResourcePage, collectNeonResourcePage, collectPostmarkResourcePage, collectQdrantAccountReports,
  collectQdrantResourcePage, collectSentryResourcePage, collectSupabaseResourcePage, collectTursoAccountReports,
  collectTursoResourcePage, collectUpstashResourcePage, hetznerPageSize, listHetznerResources, listNeonResources,
  listPostmarkResources, listQdrantResources, listSentryResources, listSupabaseResources, listTursoResources, listUpstashResources,
  neonPageSize, postmarkPageSize, qdrantPageSize, sentryPageSize, supabasePageSize, tursoPageSize
} from '../../../../../packages/providers/src/index.ts';
import type { CollectionPage, CollectionResource, Manifest } from '../../../../../packages/plugin-sdk/src/types.ts';
import { ProviderError } from '../../../../../packages/plugin-sdk/src/types.ts';

interface AccountResourceCollection {
  prefix: string;
  batchSize: number;
  historyResources?: boolean;
  supports?(credentials: Record<string,string>): boolean;
  list(manifest: Manifest, credentials: Record<string,string>, observedAt: string, cursor?: string):
    Promise<{resources: CollectionResource[]; nextCursor?: string}>;
  collect(manifest: Manifest, credentials: Record<string,string>, ids: readonly string[], observedAt: string,
    options: {date?: string; names?: ReadonlyMap<string,string>}): Promise<CollectionPage>;
  account?(manifest: Manifest, credentials: Record<string,string>, observedAt: string, options: {date?:string}): Promise<CollectionPage>;
}

export const accountResourceCollections: ReadonlyMap<string,AccountResourceCollection> = new Map([
  ['upstash', {prefix:'redis/', batchSize:4,
    list:async (manifest,credentials,observedAt) => ({resources:await listUpstashResources(manifest,credentials,observedAt)}),
    collect:collectUpstashResourcePage}],
  ['supabase',{prefix:'project/',batchSize:supabasePageSize,
    list:async (manifest,credentials,observedAt) => ({resources:await listSupabaseResources(manifest,credentials,observedAt)}),
    collect:collectSupabaseResourcePage}],
  ['sentry',{prefix:'project/',batchSize:sentryPageSize,
    list:(manifest,credentials,observedAt,cursor) => listSentryResources(manifest,credentials,observedAt,undefined,cursor),
    collect:collectSentryResourcePage}],
  ['hetzner',{prefix:'server/',batchSize:hetznerPageSize,
    list:(manifest,credentials,observedAt,cursor) => listHetznerResources(manifest,credentials,observedAt,undefined,cursor),
    collect:collectHetznerResourcePage}],
  ['neon',{prefix:'project/',batchSize:neonPageSize,
    list:(manifest,credentials,observedAt,cursor) => listNeonResources(manifest,credentials,observedAt,undefined,cursor),
    collect:collectNeonResourcePage}],
  ['postmark',{prefix:'server/',batchSize:postmarkPageSize,supports:values => Object.hasOwn(values,'accountToken'),
    list:(manifest,credentials,observedAt,cursor) => listPostmarkResources(manifest,credentials,observedAt,undefined,cursor),
    collect:collectPostmarkResourcePage}],
  ['qdrant',{prefix:'cluster/',batchSize:qdrantPageSize,historyResources:false,
    list:(manifest,credentials,observedAt,cursor) => listQdrantResources(manifest,credentials,observedAt,undefined,cursor),
    collect:collectQdrantResourcePage,account:collectQdrantAccountReports}],
  ['turso',{prefix:'database/',batchSize:tursoPageSize,
    list:(manifest,credentials,observedAt) => listTursoResources(manifest,credentials,observedAt),
    collect:collectTursoResourcePage,account:collectTursoAccountReports}]
]);

export function accountResourceCollection(providerId: string, credentials: Record<string,string>) {
  const settings = accountResourceCollections.get(providerId);
  return settings && (settings.supports?.(credentials) ?? true) ? settings : undefined;
}

export const inventoryCursorPrefix = 'inventory:';

export async function accountResourceBatch(db: D1Database, connectionId: string, settings: AccountResourceCollection, after: string | null) {
  const {results} = await db.prepare(`SELECT resource_id AS id, name FROM collection_resources
    WHERE connection_id = ? AND resource_id > ? AND substr(resource_id,1,?) = ?
    ORDER BY resource_id LIMIT ?`).bind(connectionId,after ?? '',settings.prefix.length,settings.prefix,settings.batchSize + 1).all<CollectionResource>();
  const entries = results.slice(0,settings.batchSize).map(({id}) => id);
  return {entries, names:new Map(results.map(({id,name}) => [id,name])), after:results.length > settings.batchSize ? entries.at(-1)! : null};
}

export async function collectAccountSnapshot(db: D1Database, connectionId: string, settings: AccountResourceCollection, manifest: Manifest,
  credentials: Record<string,string>, observedAt: string, cursor: string | null): Promise<CollectionPage> {
  if (!cursor || cursor.startsWith(inventoryCursorPrefix)) {
    const [list, account] = await Promise.allSettled([
      settings.list(manifest,credentials,observedAt,cursor?.slice(inventoryCursorPrefix.length)),
      !cursor && settings.account ? settings.account(manifest,credentials,observedAt,{}) : undefined
    ] as const);
    if (list.status === 'rejected' && (account.status === 'rejected' || !account.value)) throw list.reason;
    const inventory = list.status === 'fulfilled' ? list.value : undefined;
    const page: CollectionPage = account.status === 'fulfilled' && account.value ? account.value : {observations:[]};
    const failure = list.status === 'rejected' ? list.reason : account.status === 'rejected' ? account.reason : undefined;
    const error = page.error ?? (failure instanceof ProviderError ? failure.code : failure ? 'upstream_error' : undefined);
    const retryAt = Math.max(page.retryAt ?? 0,failure instanceof ProviderError ? failure.retryAt ?? 0 : 0) || undefined;
    if (!inventory) return {...page,error,retryAt};
    if (inventory.nextCursor && inventoryCursorPrefix + inventory.nextCursor === cursor) throw new ProviderError('invalid_response');
    // Queue continuation occurs after this page is committed to the durable inventory.
    const next = inventory.nextCursor ? inventoryCursorPrefix + inventory.nextCursor :
      cursor || inventory.resources.length ? settings.prefix : undefined;
    return {...page,error,retryAt,resources:inventory.resources,nextCursor:next};
  }
  const batch = await accountResourceBatch(db,connectionId,settings,cursor);
  if (!batch.entries.length) return {observations:[]};
  const page = await settings.collect(manifest,credentials,batch.entries,observedAt,{names:batch.names});
  return {...page,nextCursor:batch.after ?? undefined};
}
