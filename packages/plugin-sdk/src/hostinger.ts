import {ProviderError} from './types.ts'
import {instant} from './validation.ts'
import {previousUtcDay} from './time.ts'

export const hostingerOrigin='https://developers.hostinger.com'
export const hostingerCategories=['DOMAIN','VPS','EMAIL','HOSTING'] as const
export const hostingerPaths={subscriptions:'/api/billing/v1/subscriptions',vps:'/api/vps/v1/virtual-machines',gpu:'/api/gpu/v1/instances',
  reach:'/api/reach/v1/profiles',catalog:'/api/billing/v1/catalog',vpsMetrics:'/api/vps/v1/virtual-machines/{id}/metrics',
  gpuMetrics:'/api/gpu/v1/instances/{id}/metrics',limits:'/api/reach/v1/profiles/{uuid}/limits'} as const
export const hostingerId=/^[1-9]\d{0,18}$/
export const hostingerUuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
export type HostingerRead={category:typeof hostingerCategories[number]}|{id:string}|{uuid:string}
export function hostingerUrl(path:string,scope:HostingerRead|undefined,asOf?:string){
  const paths=hostingerPaths
  if([paths.subscriptions,paths.vps,paths.gpu,paths.reach].some(p=>p===path)&&scope===undefined)return new URL(path,hostingerOrigin)
  if(path===paths.catalog&&scope&&'category' in scope&&hostingerCategories.includes(scope.category)){
    const url=new URL(path,hostingerOrigin);url.searchParams.set('category',scope.category);return url
  }
  if(path===paths.limits&&scope&&'uuid' in scope&&hostingerUuid.test(scope.uuid))return new URL(path.replace('{uuid}',scope.uuid),hostingerOrigin)
  if((path===paths.vpsMetrics||path===paths.gpuMetrics)&&scope&&'id' in scope&&hostingerId.test(scope.id)){
    const url=new URL(path.replace('{id}',scope.id),hostingerOrigin)
    if(path===paths.vpsMetrics){
      const window=previousUtcDay(instant(asOf,true))
      url.searchParams.set('date_from',window.periodStart);url.searchParams.set('date_to',window.periodEnd)
    }
    return url
  }
  throw new ProviderError('invalid_manifest')
}
