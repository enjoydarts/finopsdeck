import {combineDecimals,decimal,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import {algoliaUsageDay} from '../../plugin-sdk/src/algolia-reads.ts'
import type {RawMetric,ReadContext} from '../src/collectors.ts'
import {coreFields,operationGroups,performanceFields,suggestionFields,suggestionTypes} from './definition.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
export function number(raw:unknown,integer=true){
  if(!(raw instanceof JsonNumber))invalid()
  const value=decimal(raw,integer)
  if(value.startsWith('-'))invalid()
  return value
}
function values(row:Record<string,unknown>,ctx:ReadContext,allowed:Set<string>){
  const details=algoliaUsageDay(ctx.asOf)
  const data=new Map<string,unknown>()
  for(const [field,series] of Object.entries(row)){
    if(!allowed.has(field)||!Array.isArray(series)||series.length!==1)invalid()
    const point=object(series[0])
    if(Object.keys(point).some(k=>k!=='t'&&k!=='v')||number(point.t)!==String(Date.parse(details.periodStart))||!('v' in point))invalid()
    data.set(field,point.v)
  }
  return {data,details}
}

const coreNames=new Set(coreFields.map(([name])=>String(name)))
export function core(row:Record<string,unknown>,ctx:ReadContext):RawMetric[]{
  const {data,details}=values(row,ctx,coreNames),out:RawMetric[]=[]
  for(const [field,id] of coreFields)if(data.has(field))out.push([id,number(data.get(field)),details])
  if(data.has('total_search_requests')&&data.has('querysuggestions_total_search_requests')){
    const diff=combineDecimals(number(data.get('total_search_requests')),number(data.get('querysuggestions_total_search_requests')),'subtract')
    if(diff.startsWith('-'))invalid()
    out.push(['daily_billed_search_requests',diff,details])
  }
  return out
}
const operations=Object.values(operationGroups).flat().map(name=>[name+'_operations',name] as const)
const extendedNames=new Set([...operations.map(([key])=>key),...suggestionFields,'insights_operations',...performanceFields.map(([key])=>key)])
export function supplemental(row:Record<string,unknown>,ctx:ReadContext):RawMetric[]{
  const {data,details}=values(row,ctx,extendedNames),out:RawMetric[]=[]
  const scoped=(path:string)=>({...details,resourceId:ctx.resourceId+'/'+path})
  for(const [key,op] of operations)if(data.has(key))out.push(['daily_operation_count',number(data.get(key)),scoped('operation/'+op)])
  for(const [i,key] of suggestionFields.entries())if(data.has(key)){
    out.push(['daily_query_suggestions_operations_by_type',number(data.get(key)),scoped('query-suggestions/'+suggestionTypes[i])])
  }
  if(data.has('insights_operations'))out.push(['daily_insights_operations',number(data.get('insights_operations')),details])
  for(const [field,id,unit,scope] of performanceFields){
    if(!data.has(field))continue
    const value=(raw:unknown)=>{
      const n=number(raw,unit==='requests')
      if(unit==='percent'&&combineDecimals('100',n,'subtract').startsWith('-'))invalid()
      return n
    }
    if(scope==='scalar')out.push([id,value(data.get(field)),details])
    else{
      const entries=Object.entries(object(data.get(field)))
      if(entries.length>512)invalid()
      for(const [code,raw] of entries){
        if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(code))invalid()
        const group=scope==='ssd'||scope==='capacity'?'degradation/'+scope:scope
        out.push([id,value(raw),scoped(group+'/'+code)])
      }
    }
  }
  return out
}
