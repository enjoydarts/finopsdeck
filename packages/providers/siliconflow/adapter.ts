import {decimal,JsonNumber,object,ProviderError,type Manifest} from '../../plugin-sdk/src/index.ts'
import {collectReports} from '../src/collection-reports.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {walletFields} from './definition.ts'

function invalid():never {throw new ProviderError('invalid_response')}

function checkCurrency(row:Record<string,unknown>){
  for(const key of ['currency','currencyCode','currency_code']){
    if(key in row&&row[key]!=='USD')invalid()
  }
}

export const siliconflowBalance:Adapter={
  auth:'bearer',path:'/v1/user/info',source:'siliconflow-international-wallet',
  refreshMetrics:walletFields.map(([,id])=>id),
  decode(row){
    const allowed=['code','status','data','message','currency','currencyCode','currency_code']
    if(Object.keys(row).some(name=>!allowed.includes(name))||row.status!==true||
      !(row.code instanceof JsonNumber)||row.code.source!=='20000')invalid()
    const data=object(row.data)
    checkCurrency(row)
    checkCurrency(data)
    return walletFields.map(([field,id]):RawMetric=>{
      const value=data[field]
      if(typeof value!=='string')invalid()
      return [id,decimal(value),{currency:'USD'}]
    })
  }
}

const modelId=/^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/
const modelList:Adapter={
  auth:'bearer',path:'/v1/models',source:'siliconflow-international-models',
  refreshMetrics:['visible_model_count','model_listed'],
  decode(row){
    if(Object.keys(row).some(key=>key!=='object'&&key!=='data')||row.object!=='list'||
      !Array.isArray(row.data)||row.data.length>2000)return invalid()
    const ids=new Set<string>()
    for(const entry of row.data){
      const model=object(entry),id=model.id
      if(model.object!=='model'||typeof id!=='string'||id.length>192||!modelId.test(id)||ids.has(id))return invalid()
      ids.add(id)
    }
    const listed=Array.from(ids,(id):RawMetric=>['model_listed','1',{resourceId:'model/'+id}])
    return [['visible_model_count',String(ids.size)],...listed]
  }
}

export async function collectSiliconflowPage(manifest:Manifest,credentials:Record<string,string>,observedAt:string,
  fetcher:typeof fetch=fetch,receivedAt?:()=>string){
  const page=await collectReports(manifest,credentials,[siliconflowBalance,modelList].map(adapter=>({
    adapter,asOf:observedAt,resourceId:'account',receivedAt
  })),fetcher)
  if(!page.refreshMetricIds?.includes('siliconflow.model_listed'))return page
  const resources=page.observations.filter(point=>point.metricId==='siliconflow.model_listed')
    .map(({resourceId:id})=>({id,name:id.slice('model/'.length)}))
  return {...page,resources,completedResourcePrefixes:['model/']}
}
