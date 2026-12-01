import {instant} from './validation.ts'
import {ProviderError} from './types.ts'

export const dataForSeoOrigin='https://api.dataforseo.com'
export const dataForSeoUserPath='/v3/appendix/user_data'
export const dataForSeoFamilies=['ai_optimization','app_data','backlinks','business_data','content_analysis','dataforseo_labs',
  'domain_analytics','keywords_data','merchant','on_page','serp'] as const
export type DataForSeoFamily=typeof dataForSeoFamilies[number]
export const dataForSeoTaskPath=(id:DataForSeoFamily)=>'/v3/'+id+'/id_list'
export const dataForSeoPageSize=1000
export const dataForSeoTaskPages=8
export type DataForSeoRead={family:DataForSeoFamily; date:string;offset:number}
const dayMs=86_400_000

export function dataForSeoRange(date:string) {
  if(!/^\d{4}-\d\d-\d\d$/.test(date))throw new ProviderError('invalid_manifest')
  const periodStart=instant(date+'T00:00:00Z',true)
  const periodEnd=new Date(Date.parse(periodStart)+dayMs).toISOString()
  return {periodStart,periodEnd}
}
export function dataForSeoTime(at:string) {
  return at.slice(0,19).replace('T',' ')+' +00:00'
}
export function dataForSeoRequest(path:string,read?:DataForSeoRead,at?:string) {
  const invalid=()=>{throw new ProviderError('invalid_manifest')}
  if(!read) {
    if(path!==dataForSeoUserPath)return invalid()
    return {url:new URL(path,dataForSeoOrigin)}
  }
  if(!at||!dataForSeoFamilies.includes(read.family)||path!==dataForSeoTaskPath(read.family)||
    !Number.isInteger(read.offset)||read.offset<0||read.offset>=dataForSeoTaskPages*dataForSeoPageSize||
    read.offset%dataForSeoPageSize!==0)return invalid()
  const {periodStart,periodEnd}=dataForSeoRange(read.date)
  if(instant(at,true)<periodEnd)return invalid()
  const body={datetime_from:dataForSeoTime(periodStart),
    datetime_to:dataForSeoTime(new Date(Date.parse(periodEnd)-1000).toISOString()),
    limit:dataForSeoPageSize,offset:read.offset,sort:'asc',include_metadata:false}
  return {url:new URL(path,dataForSeoOrigin),body}
}
