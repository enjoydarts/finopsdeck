import {
  decimal, instant, JsonNumber, object, ProviderError, type CollectionPage, type CollectionResource,
  type Endpoint, type Manifest, type ProviderContext, type ProviderObservation, type ProviderPlugin
} from '../../plugin-sdk/src/index.ts'
import { observations } from '../src/collectors.ts'

const perPage = 100
const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i

export const cloudflareEndpoint: Endpoint = {
  auth:'bearer',
  path:'/client/v4/accounts/{accountId}/d1/database?fields=uuid,name,file_size&per_page=' + perPage,
  pageParameter:'page'
}

export function cloudflareCredentials(credentials: Record<string,string>): Record<string,string> {
  // Previously saved connections also contain the UUID in their encrypted credentials.
  if (credentials && typeof credentials === 'object' && !Array.isArray(credentials) && Object.hasOwn(credentials,'databaseId')) {
    const {databaseId: _databaseId, ...accountCredentials} = credentials
    return accountCredentials
  }
  return credentials
}

function parseCursor(cursor: string | undefined): {page:number; expectedTotal?:number} {
  if (cursor === undefined) return {page:1}
  const match = /^d1\.([1-9]\d*)\.([1-9]\d*)$/.exec(cursor)
  if (!match) throw new ProviderError('unsupported_cursor')
  const page = Number(match[1])
  const expectedTotal = Number(match[2])
  if (!Number.isSafeInteger(expectedTotal) || page < 2 || page > Math.ceil(expectedTotal / perPage)) {
    throw new ProviderError('unsupported_cursor')
  }
  return {page,expectedTotal}
}

function count(value: unknown): number {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  const parsed = Number(decimal(value,true))
  if (!Number.isSafeInteger(parsed)) throw new ProviderError('invalid_response')
  return parsed
}

export function cloudflarePlugin(manifest: Manifest): ProviderPlugin {
  async function snapshot(ctx: ProviderContext, cursor?: string): Promise<CollectionPage & {resources: readonly CollectionResource[]}> {
    const asOf = instant(ctx.now,true)
    const {page,expectedTotal} = parseCursor(cursor)
    const payload = object(await ctx.http.get(page))
    if (payload.success !== true || !Array.isArray(payload.errors) || payload.errors.length || !Array.isArray(payload.result)) {
      throw new ProviderError('invalid_response')
    }
    const info = object(payload.result_info)
    const total = count(info.total_count)
    const offset = (page - 1) * perPage
    if (count(info.page) !== page || count(info.per_page) !== perPage ||
      (expectedTotal !== undefined && expectedTotal !== total) || offset > total ||
      payload.result.length !== Math.min(perPage,total - offset)) {
      throw new ProviderError('invalid_response')
    }

    const seen = new Set<string>()
    const resources: CollectionResource[] = []
    const points: ProviderObservation[] = []
    for (const entry of payload.result) {
      const row = object(entry)
      if (typeof row.uuid !== 'string' || !uuidPattern.test(row.uuid) || typeof row.name !== 'string' || !row.name.trim()) {
        throw new ProviderError('invalid_response')
      }
      const id = 'd1/' + row.uuid.toLowerCase()
      if (seen.has(id)) throw new ProviderError('invalid_response')
      seen.add(id)
      resources.push({id,name:row.name})
      if (row.file_size !== undefined && row.file_size !== null) {
        points.push(...observations({manifest,asOf,resourceId:id},[['d1_storage',row.file_size]]))
      }
    }
    return total - offset > perPage
      ? {resources,observations:points,nextCursor:'d1.' + (page + 1) + '.' + total}
      : {resources,observations:points}
  }

  return {
    manifest,
    async validate(ctx) {
      await snapshot(ctx)
      return {ok:true}
    },
    async discover(ctx,cursor) {
      const page = await snapshot(ctx,cursor)
      return {
        capabilities:manifest.capabilities,
        resources:page.resources.map(({id}) => ({id,coverage:'resource'})),
        ...(page.nextCursor === undefined ? {} : {nextCursor:page.nextCursor})
      }
    },
    async collect(ctx,jobId,cursor) {
      if (jobId !== manifest.jobs[0]!.id) throw new ProviderError('invalid_manifest')
      return snapshot(ctx,cursor)
    }
  }
}
