import {decimal,instant,JsonNumber,object,ProviderError,validateCredentials,type Manifest} from '../../plugin-sdk/src/index.ts'
import {collectReports} from '../src/collection-reports.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {modelLimits,walletAmounts} from './definition.ts'
import {deepseekFilesMaxPages,deepseekFilesPageSize} from '../../plugin-sdk/src/ai-account-reads.ts'

const invalid=()=>new ProviderError('invalid_response')
function record(value:unknown,fields:readonly string[]){
  const row=object(value)
  if(Object.keys(row).some(k=>!fields.includes(k)))throw invalid()
  return row
}
function walletRows(root:Record<string,unknown>){
  record(root,['balance_infos','is_available'])
  if(!Object.keys(root).length)throw invalid()
  if(root.is_available!==undefined&&typeof root.is_available!=='boolean')throw invalid()
  if(root.balance_infos===undefined)return undefined
  if(!Array.isArray(root.balance_infos)||root.balance_infos.length>2)throw invalid()
  const currencies=new Set<string>()
  return root.balance_infos.map(info=>{
    const row=record(info,['currency',...walletAmounts])
    if((row.currency!=='USD'&&row.currency!=='CNY')||currencies.has(row.currency))throw invalid()
    currencies.add(row.currency)
    return row
  })
}
export const deepseekBalanceAdapter:Adapter={
  auth:'bearer',path:'/user/balance',source:'deepseek-user-balance',allowEmpty:true,
  decode(root){
    const rows=walletRows(root),metrics:RawMetric[]=[]
    for(const row of rows??[]){
      for(const key of walletAmounts){
        if(!Object.hasOwn(row,key))continue
        const value=row[key]
        if(typeof value!=='string')throw invalid()
        metrics.push([key,decimal(value),{currency:row.currency as string}])
      }
    }
    if(root.is_available!==undefined)metrics.push(['balance_available',root.is_available?'1':'0'])
    return metrics
  },
  decodeResourceRefresh(root){
    const rows=root.balance_infos as Record<string,unknown>[]|undefined
    const metricIds=walletAmounts.filter(key=>rows?.every(row=>Object.hasOwn(row,key))).map(key=>'deepseek.'+key)
    if(root.is_available!==undefined)metricIds.push('deepseek.balance_available')
    return metricIds.length?[{resourceId:'account',metricIds}]:[]
  }
}
const modelFields=['id','object','owned_by','name','context_window','max_output_tokens','input_modalities','output_modalities','effort','api_capabilities']
const deepseekModels:Adapter={
  auth:'bearer',path:'/models',source:'deepseek-models',
  refreshMetrics:['visible_models','model_listed',...Object.values(modelLimits)],
  decode(root){
    record(root,['object','data'])
    if(root.object!=='list'||!Array.isArray(root.data))throw invalid()
    const ids=new Set<string>(),metrics:RawMetric[]=[['visible_models',String(root.data.length)]]
    for(const value of root.data){
      const row=record(value,modelFields)
      if(row.object!=='model'||typeof row.owned_by!=='string'||!row.owned_by.trim()||
        typeof row.id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/.test(row.id)||ids.has(row.id))throw invalid()
      ids.add(row.id)
      const details={resourceId:'model/'+row.id}
      metrics.push(['model_listed','1',details])
      for(const [field,metric] of Object.entries(modelLimits)){
        if(!Object.hasOwn(row,field))continue
        const limit=row[field]
        if(!(limit instanceof JsonNumber))throw invalid()
        metrics.push([metric,decimal(limit,true),details])
      }
    }
    return metrics
  }
}

const purposes=['user_data','text_recognition','rich_layout_recognition'] as const
type Purpose=typeof purposes[number]
function filePurpose(value:unknown):value is Purpose{
  return purposes.some(purpose=>purpose===value)
}
const deepseekFiles:Adapter={
  auth:'bearer',path:'/files',pageParameter:'cursor',source:'deepseek-files',
  refreshMetrics:['listed_files','listed_file_bytes'],
  pagination:{maxRequests:deepseekFilesMaxPages,async read(http){
    const seen=new Set<string>()
    const byPurpose=new Map<Purpose,{count:number;bytes:bigint}>()
    let bytes=0n,previousCreated=0n,after:string|undefined
    for(let page=0;page<deepseekFilesMaxPages;page++){
      const root=record(await http.get(after),['object','data','has_more','first_id','last_id'])
      if(root.object!=='list'||typeof root.has_more!=='boolean'||!Array.isArray(root.data)||root.data.length>deepseekFilesPageSize||
        (!root.data.length&&(root.has_more||page>0)))throw invalid()
      let first:string|undefined,last:string|undefined
      for(const value of root.data){
        const file=record(value,['id','object','bytes','created_at','filename','purpose','expires_at'])
        if(file.object!=='file'||typeof file.id!=='string'||!/^file-api-[A-Za-z0-9_-]{1,120}$/.test(file.id)||seen.has(file.id)||
          !(file.bytes instanceof JsonNumber)||!(file.created_at instanceof JsonNumber)||typeof file.filename!=='string'||
          !filePurpose(file.purpose))throw invalid()
        const size=BigInt(decimal(file.bytes,true)),created=BigInt(decimal(file.created_at,true))
        if(size<0n||created<previousCreated)throw invalid()
        previousCreated=created
        first??=file.id
        last=file.id
        seen.add(file.id)
        const group=byPurpose.get(file.purpose)??{count:0,bytes:0n}
        group.count++
        group.bytes+=size
        byPurpose.set(file.purpose,group)
        bytes+=size
      }
      if(Object.hasOwn(root,'first_id')&&root.first_id!==(first??null)||
        Object.hasOwn(root,'last_id')&&root.last_id!==(last??null))throw invalid()
      if(!root.has_more){
        const totals:RawMetric[]=[['listed_files',String(seen.size)],['listed_file_bytes',bytes.toString()]]
        for(const purpose of purposes){
          const group=byPurpose.get(purpose)
          if(group){
            const details={resourceId:'file-purpose/'+purpose}
            totals.push(['listed_files',String(group.count),details],['listed_file_bytes',group.bytes.toString(),details])
          }
        }
        return {totals}
      }
      after=last
    }
    throw invalid()
  }},
  decode:aggregate=>aggregate.totals as RawMetric[]
}

export async function collectDeepseekPage(manifest:Manifest,credentials:Record<string,string>,at:string,fetcher:typeof fetch=fetch,
  cursor?:string,receivedAt?:()=>string){
  if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
  validateCredentials(manifest,credentials)
  const asOf=instant(at,true)
  return collectReports(manifest,credentials,[deepseekBalanceAdapter,deepseekModels,deepseekFiles]
    .map(adapter=>({adapter,asOf,receivedAt,resourceId:'account'})),fetcher)
}
