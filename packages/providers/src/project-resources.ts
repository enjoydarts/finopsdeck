import type {CollectionPage,Manifest} from '../../plugin-sdk/src/index.ts'
import {collectSentryPage} from '../sentry/stats.ts'
import {sentryPageSize} from '../../plugin-sdk/src/sentry.ts'
import {collectHetznerPage} from '../hetzner/adapter.ts'
export {listSentryResources,collectSentryResourcePage,collectSentryAccountReports} from '../sentry/stats.ts'
export {listHetznerResources,collectHetznerResourcePage,hetznerPageSize,hetznerInventoryPrefixes} from '../hetzner/adapter.ts'
export {sentryPageSize}

type ProviderId='sentry'|'hetzner'
export function usesProjectInventory(id:string,credentials:Record<string,string>):id is ProviderId{
  return (id==='sentry'&&!Object.hasOwn(credentials,'projectId'))||(id==='hetzner'&&!Object.hasOwn(credentials,'serverId'))
}
export function collectProjectInventoryPage(id:ProviderId,manifest:Manifest,credentials:Record<string,string>,
  now:string,fetcher:typeof fetch,cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  return (id==='sentry'?collectSentryPage:collectHetznerPage)(manifest,credentials,now,fetcher,cursor,date,receivedAt)
}
