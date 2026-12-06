import {
  bunnyPageSize, collectBunnyAccountReports, collectBunnyResourcePage, listBunnyResources,
  collectGitlabResourcePage, gitlabNamespaceBatchSize, listGitlabResources, collectSentryAccountReports,
  collectHostingerAccountReports, collectHostingerResourcePage, hostingerBatchSize, listHostingerResources, hetznerInventoryPrefixes,
  collectHetznerResourcePage, collectNeonFreeOrganization, collectNeonResourcePage, collectPostmarkResourcePage, collectQdrantAccountReports,
  collectQdrantResourcePage, collectSentryResourcePage, collectSupabaseResourcePage, collectTursoAccountReports,
  collectTursoResourcePage, collectUpstashProductStats, collectUpstashAccountResourcePage, hetznerPageSize, listHetznerResources, listNeonResources,
  listPostmarkResources, listQdrantResources, listSentryResources, listSupabaseResourcePage, listTursoResources, listUpstashAccountResources,
  upstashResourcePrefixes,upstashPageSize,
  collectMailersendAccountReports, collectMailersendResourcePage, listMailersendResources, mailersendBatchSize,
  collectDataForSeoAccount, collectDataForSeoResource, dataForSeoPrefix, listDataForSeoResources,
  collectTelnyxAccountReports, collectTelnyxResourcePage, listTelnyxResources, telnyxBatchSize, telnyxCollectionPrefixes,
  telnyxInventoryPrefixes, telnyxHistoryPrefixes,
  neonPageSize, neonSnapshotBatchSize, postmarkPageSize, qdrantPageSize, sentryPageSize, supabasePageSize, tursoPageSize
} from '../../../../../packages/providers/src/index.ts';
import type { CollectionPage, CollectionResource, Manifest, NeonFreeComputePlan, ResourceMetricRefresh } from '../../../../../packages/plugin-sdk/src/types.ts';
import { ProviderError } from '../../../../../packages/plugin-sdk/src/types.ts';
import { readNeonFreePlanForScan } from './neon-free-compute-store.ts';
import { verifyNeonFreeStorageOrgScope } from '../../../../../packages/providers/src/neon-free-storage-scope.ts';

interface AccountResourceCollection {
  prefix: string;
  batchSize: number;
  historyBatchSize?: number;
  historyResources?: boolean;
  inventoryPrefixes?: readonly string[];
  collectionPrefixes?: readonly string[];
  historyPrefixes?: readonly string[];
  supports?(credentials: Record<string,string>): boolean;
  list(manifest: Manifest, credentials: Record<string,string>, observedAt: string, cursor?: string, receivedAt?: () => string):
    Promise<{resources: CollectionResource[]; observations?:CollectionPage['observations']; neonMatchedProjects?:number} &
      Pick<CollectionPage, 'nextCursor'|'sources'|'error'|'retryAt'|'refreshResourceMetrics'|'completedResourcePrefixes'>>;
  collect(manifest: Manifest, credentials: Record<string,string>, ids: readonly string[], observedAt: string,
    options: {date?: string; names?: ReadonlyMap<string,string>; receivedAt?: () => string; scanStartedAt?: string; neonFreePlan?: NeonFreeComputePlan}): Promise<CollectionPage>;
  account?(manifest: Manifest, credentials: Record<string,string>, observedAt: string, options: {date?:string;receivedAt?:()=>string}): Promise<CollectionPage>;
}

export const accountResourceCollections: ReadonlyMap<string,AccountResourceCollection> = new Map([
  ['dataforseo',{prefix:dataForSeoPrefix,batchSize:1,
    inventoryPrefixes:[dataForSeoPrefix],collectionPrefixes:[dataForSeoPrefix],
    list:(manifest,credentials,_observedAt,cursor)=>listDataForSeoResources(manifest,credentials,cursor),
    collect:collectDataForSeoResource,account:collectDataForSeoAccount}],
  ['bunny',{prefix:'pull-zone/',batchSize:bunnyPageSize,
    list:(manifest,credentials,observedAt,cursor,receivedAt) => listBunnyResources(manifest,credentials,observedAt,undefined,cursor,receivedAt),
    collect:collectBunnyResourcePage,account:collectBunnyAccountReports}],
  ['gitlab',{prefix:'namespace/',batchSize:gitlabNamespaceBatchSize,
    list:(manifest,credentials,observedAt,cursor,receivedAt) => listGitlabResources(manifest,credentials,observedAt,undefined,cursor,receivedAt),
    collect:(manifest,credentials,ids,observedAt,options) => collectGitlabResourcePage(manifest,credentials,ids,observedAt,
      {...options,date:options.date ? options.date.slice(0,7)+'-01' : undefined})}],
  ['upstash', {prefix:'redis/', batchSize:upstashPageSize,
    inventoryPrefixes:upstashResourcePrefixes,collectionPrefixes:upstashResourcePrefixes,
    list:(manifest,credentials,observedAt) => listUpstashAccountResources(manifest,credentials,observedAt),
    collect:collectUpstashAccountResourcePage,account:collectUpstashProductStats}],
  ['supabase',{prefix:'project/',batchSize:supabasePageSize,
    list:(manifest,credentials,observedAt,cursor) => listSupabaseResourcePage(manifest,credentials,observedAt,undefined,cursor),
    collect:collectSupabaseResourcePage}],
  ['sentry',{prefix:'project/',batchSize:sentryPageSize,
    list:(manifest,credentials,observedAt,cursor) => listSentryResources(manifest,credentials,observedAt,undefined,cursor),
    collect:collectSentryResourcePage,account:collectSentryAccountReports}],
  ['hetzner',{prefix:'server/',batchSize:hetznerPageSize,
    inventoryPrefixes:hetznerInventoryPrefixes,collectionPrefixes:['server/','load-balancer/'],
    list:(manifest,credentials,observedAt,cursor,receivedAt) => listHetznerResources(manifest,credentials,observedAt,undefined,cursor,receivedAt),
    collect:collectHetznerResourcePage}],
  ['hostinger',{prefix:'vps/',batchSize:hostingerBatchSize,
    inventoryPrefixes:['subscription/','vps/','gpu/','reach-order/'],collectionPrefixes:['vps/','gpu/','reach-order/'],historyPrefixes:['vps/'],
    list:(manifest,credentials,observedAt,cursor,receivedAt) => listHostingerResources(manifest,credentials,observedAt,undefined,cursor,receivedAt),
    collect:collectHostingerResourcePage,account:collectHostingerAccountReports}],
  ['mailersend',{prefix:'domain/',batchSize:mailersendBatchSize,
    inventoryPrefixes:['domain/'],collectionPrefixes:['domain/'],historyPrefixes:['domain/'],
    list:(manifest,credentials,observedAt,cursor,receivedAt)=>listMailersendResources(manifest,credentials,observedAt,undefined,cursor,receivedAt),
    collect:collectMailersendResourcePage,account:collectMailersendAccountReports}],
  ['telnyx',{prefix:'product/',batchSize:telnyxBatchSize,
    inventoryPrefixes:telnyxInventoryPrefixes,collectionPrefixes:telnyxCollectionPrefixes,historyPrefixes:telnyxHistoryPrefixes,
    list:(manifest,credentials,observedAt,cursor,receivedAt)=>listTelnyxResources(manifest,credentials,observedAt,undefined,cursor,receivedAt),
    collect:collectTelnyxResourcePage,account:collectTelnyxAccountReports}],
  ['neon',{prefix:'project/',batchSize:neonSnapshotBatchSize,historyBatchSize:neonPageSize,
    list:(manifest,credentials,observedAt,cursor) => listNeonResources(manifest,credentials,observedAt,undefined,cursor,neonPageSize,!cursor),
    collect:collectNeonResourcePage}],
  ['postmark',{prefix:'server/',batchSize:postmarkPageSize,supports:values => Object.hasOwn(values,'accountToken'),
    list:(manifest,credentials,observedAt,cursor,receivedAt) => listPostmarkResources(manifest,credentials,observedAt,undefined,cursor,receivedAt),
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

export async function accountResourceBatch(db: D1Database, connectionId: string, settings: AccountResourceCollection, after: string | null, history = false) {
  const prefixes = (history ? settings.historyPrefixes : undefined) ?? settings.collectionPrefixes ?? [settings.prefix];
  const limit = (history ? settings.historyBatchSize : undefined) ?? settings.batchSize;
  const {results} = await db.prepare(`SELECT resource_id AS id, name FROM collection_resources
    WHERE connection_id = ? AND resource_id > ? AND EXISTS (
      SELECT 1 FROM json_each(?) p WHERE substr(resource_id,1,length(p.value)) = p.value)
    ORDER BY resource_id LIMIT ?`).bind(connectionId,after ?? '',JSON.stringify(prefixes),limit + 1).all<CollectionResource>();
  const entries = results.slice(0,limit).map(({id}) => id);
  return {entries, names:new Map(results.map(({id,name}) => [id,name])), after:results.length > limit ? entries.at(-1)! : null};
}

export async function collectAccountSnapshot(db: D1Database, connectionId: string, settings: AccountResourceCollection, manifest: Manifest,
  credentials: Record<string,string>, observedAt: string, cursor: string | null, receivedAt?: () => string,
  scanStartedAt?: string): Promise<CollectionPage> {
  if (!cursor || cursor.startsWith(inventoryCursorPrefix)) {
    const [list, account] = await Promise.allSettled([
      settings.list(manifest,credentials,observedAt,cursor?.slice(inventoryCursorPrefix.length),receivedAt),
      cursor ? undefined : manifest.id === 'neon' ? collectNeonFreeOrganization(manifest,credentials,observedAt)
        : settings.account?.(manifest,credentials,observedAt,{receivedAt})
    ] as const);
    if (list.status === 'rejected' && (account.status === 'rejected' || !account.value)) {
      if (list.reason instanceof ProviderError && account.status === 'rejected' && account.reason instanceof ProviderError) {
        throw new ProviderError(list.reason.code,Math.max(list.reason.retryAt ?? 0,account.reason.retryAt ?? 0) || undefined,
          list.reason.httpStatus,[...(list.reason.sources ?? []),...(account.reason.sources ?? [])]);
      }
      throw list.reason;
    }
    const inventory = list.status === 'fulfilled' ? list.value : undefined;
    const page: CollectionPage = account.status === 'fulfilled' && account.value ? account.value : {observations:[]};
    const failure = list.status === 'rejected' ? list.reason : account.status === 'rejected' ? account.reason : undefined;
    const error = page.error ?? inventory?.error ?? (failure instanceof ProviderError ? failure.code : failure ? 'upstream_error' : undefined);
    const retryAt = Math.max(page.retryAt ?? 0,inventory?.retryAt ?? 0,failure instanceof ProviderError ? failure.retryAt ?? 0 : 0) || undefined;
    const sources = [
      ...(page.sources ?? (account.status === 'rejected' && account.reason instanceof ProviderError ? account.reason.sources : undefined) ?? []),
      ...(inventory?.sources ?? (list.status === 'rejected' && list.reason instanceof ProviderError ? list.reason.sources : undefined) ?? [])
    ];
    if (!inventory) return {...page,error,retryAt,sources};
    if (inventory.nextCursor && inventoryCursorPrefix + inventory.nextCursor === cursor) throw new ProviderError('invalid_response');
    const completedResourcePrefixes = inventory.completedResourcePrefixes;
    if (completedResourcePrefixes?.some(prefix => !settings.inventoryPrefixes?.includes(prefix))) throw new ProviderError('invalid_response');
    // Queue continuation occurs after this page is committed to the durable inventory.
    const next = inventory.nextCursor ? inventoryCursorPrefix + inventory.nextCursor :
      cursor || inventory.resources.length ? settings.prefix : undefined;
    const observations = inventory.observations ? [...page.observations,...inventory.observations] : page.observations;
    const refreshResourceMetrics = inventory.refreshResourceMetrics
      ? [...(page.refreshResourceMetrics ?? []),...inventory.refreshResourceMetrics] : page.refreshResourceMetrics;
    const neonFreeStorageOrgScope = !cursor && page.neonFreeComputePlan === 'free'
      ? await verifyNeonFreeStorageOrgScope(manifest,credentials,inventory.neonMatchedProjects ?? 0,observedAt) : undefined;
    return {...page,observations,error,retryAt,sources,refreshResourceMetrics,resources:inventory.resources,completedResourcePrefixes,nextCursor:next,
      ...(neonFreeStorageOrgScope === undefined ? {} : {neonFreeStorageOrgScope})};
  }
  const batch = await accountResourceBatch(db,connectionId,settings,cursor === settings.prefix ? null : cursor);
  if (!batch.entries.length) return {observations:[]};
  const neonFreePlan = manifest.id === 'neon' && scanStartedAt
    ? await readNeonFreePlanForScan(db,connectionId,scanStartedAt)
    : undefined;
  const page = await settings.collect(manifest,credentials,batch.entries,observedAt,{names:batch.names,receivedAt,scanStartedAt,neonFreePlan});
  return {...page,nextCursor:batch.after ?? undefined};
}

export function scopedMetricRefreshWrites(db: D1Database,
  job: {connectionId:string;generation:number;leaseToken:string;observedAt:string}, refreshes: readonly ResourceMetricRefresh[] | undefined) {
  if (!refreshes?.length) return [];
  return [db.prepare(`DELETE FROM metric_current AS m WHERE m.connection_id = ? AND m.observed_at < ?
    AND EXISTS (SELECT 1 FROM json_each(?) scopes JOIN json_each(scopes.value,'$.metricIds') metrics
      WHERE metrics.value = m.metric_id
        AND (m.resource_id = json_extract(scopes.value,'$.resourceId') OR
          (json_extract(scopes.value,'$.descendants') = 1 AND
            substr(m.resource_id,1,length(json_extract(scopes.value,'$.resourceId'))+1) = json_extract(scopes.value,'$.resourceId') || '/')))
    AND EXISTS (SELECT 1 FROM connections c
      WHERE c.id = m.connection_id AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused')`)
    .bind(job.connectionId,job.observedAt,JSON.stringify(refreshes),job.generation,job.leaseToken)];
}

export function completedInventoryWrites(db: D1Database,
  job: {connectionId:string;generation:number;leaseToken:string}, startedAt: string, prefixes: readonly string[]) {
  const families = JSON.stringify(prefixes);
  const lease = [job.connectionId,job.generation,job.leaseToken] as const;
  const stillLeased = `EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ? AND status <> 'paused')`;
  const absent = (resource: 'm.resource_id' | 'm.scope_id') => `EXISTS (SELECT 1 FROM json_each(?) family
    WHERE substr(${resource},1,length(family.value)) = family.value AND NOT EXISTS (
      SELECT 1 FROM collection_resources r WHERE r.connection_id = m.connection_id AND r.seen_at >= ?
        AND (r.resource_id = ${resource} OR r.resource_id = CASE
          WHEN instr(substr(${resource},length(family.value)+1),'/') > 0
          THEN substr(${resource},1,length(family.value)+instr(substr(${resource},length(family.value)+1),'/')-1) END)))`;
  return [
    db.prepare(`DELETE FROM metric_current AS m WHERE m.connection_id = ? AND ${stillLeased} AND ${absent('m.resource_id')}`)
      .bind(job.connectionId,...lease,families,startedAt),
    db.prepare(`DELETE FROM quota_windows AS m WHERE m.connection_id = ? AND m.origin = 'provider' AND (m.window_end IS NULL OR m.window_end > ?)
      AND ${stillLeased} AND ${absent('m.scope_id')}`)
      .bind(job.connectionId,startedAt,...lease,families,startedAt),
    // A complete parent inventory can remove a vanished subtree. Preserve children
    // of a still-visible parent until their own inventory also completes.
    db.prepare(`DELETE FROM collection_resources AS m WHERE m.connection_id = ? AND m.seen_at < ? AND ${stillLeased}
      AND ${absent('m.resource_id')}`)
      .bind(job.connectionId,startedAt,...lease,families,startedAt)
  ];
}
