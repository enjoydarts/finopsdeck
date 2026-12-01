import {instant,previousUtcDay,ProviderError,validateCredentials,type CollectionPage,type Manifest} from '../../plugin-sdk/src/index.ts'
import {nanoCredential,nanoDayPath,nanoPaths} from '../../plugin-sdk/src/nanogpt.ts'
import type {Adapter} from '../src/collectors.ts'
import {collectReports} from '../src/collection-reports.ts'
import {balances,subscription,managedKeys,dailyKey,dailyModels,keyId} from './data.ts'
import {capFields,quotaFields,dailyFields} from './definition.ts'

export const nanoBalance:Adapter={auth:'x-api-key',path:nanoPaths.balance,emptyPost:true,source:'nanogpt-balance',decode:balances,
  refreshMetrics:['usd_balance','nano_balance']}
const quotaMetrics=['subscription_active',...quotaFields.flatMap(([,id])=>['used','limit','remaining'].map(k=>id+'_'+k))]
function quotas(management:boolean):Adapter{
  return {auth:'bearer',path:management?nanoPaths.managementQuota:nanoPaths.quota,source:management?'nanogpt-management-subscription':'nanogpt-subscription-usage',
    refreshMetrics:quotaMetrics,decode:subscription,optionalPermission:management?true:undefined}
}
const keyLimits:Adapter={auth:'bearer',path:nanoPaths.keys,source:'nanogpt-management-keys',optionalPermission:true,
  refreshMetrics:capFields.map(v=>v.id),allowEmpty:true,decode:(row,ctx)=>managedKeys(row,ctx.asOf)}
async function keyBinding(key:string){
  const bytes=new TextEncoder().encode('finopsdeck/nanogpt/key/v1\0'+key)
  const digest=await crypto.subtle.digest('SHA-256',bytes)
  return 'key/'+Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')
}
export async function collectNanogptPage(manifest:Manifest,credentials:Record<string,string>,at:string,fetcher:typeof fetch=fetch,
  cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
  at=instant(at,true)
  validateCredentials(manifest,credentials)
  const management=nanoCredential(credentials.apiKey!)==='management'
  const day=date??previousUtcDay(at).periodStart.slice(0,10)
  const path=nanoDayPath(day)
  if(day>=at.slice(0,10))throw new ProviderError('invalid_timestamp')
  if(management&&date!==undefined)return {observations:[]}
  const reports:Adapter[]=management?[quotas(true),keyLimits]:date===undefined?[nanoBalance,quotas(false)]:[]
  if(!management){
    const binding=await keyBinding(credentials.apiKey!)
    reports.push({auth:'bearer',path,source:'nanogpt-key-usage',decode:(row,ctx)=>dailyKey(row,day,ctx.asOf,binding),
      embeddedReport:{source:'nanogpt-key-model-usage',decode:row=>({metrics:dailyModels(row,day),
        ...(date===undefined?{refresh:[{resourceId:keyId(row.apiKey)+'/model',descendants:true,
          metricIds:dailyFields.map(([,suffix])=>'nanogpt.daily_model_'+suffix)}]}:{})})}})
  }
  // The day is fixed above. Both the aggregate and its embedded model report are validated at receipt.
  try {
    return await collectReports(manifest,credentials,reports.map(adapter=>({adapter,asOf:at,resourceId:'account',receivedAt})),fetcher)
  } catch(error){
    if(management&&error instanceof ProviderError&&error.sources?.length&&error.sources.every(s=>s.error==='unauthorized')){
      throw new ProviderError('unauthorized',error.retryAt,error.httpStatus??403,error.sources)
    }
    throw error
  }
}
