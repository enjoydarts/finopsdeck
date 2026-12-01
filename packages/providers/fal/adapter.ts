import {combineDecimals,currency,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import {falRoutes as routes,falCursor,falPageBudget,falPageLimit} from '../../plugin-sdk/src/fal.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'
import {falEstimate,falInvoice} from './focus.ts'

const base={auth:'key',optionalPermission:true} as const
function invalid():never {throw new ProviderError('invalid_response')}
function num(raw:unknown,whole=false) {
  if(!(raw instanceof JsonNumber)) return invalid()
  const value=decimal(raw,whole)
  return value.startsWith('-')?invalid():value
}
function text(raw:unknown) {
  if(typeof raw!=='string' || !raw.length || raw.length>256 || !raw.isWellFormed() || /[\x00-\x1f\x7f]/.test(raw)) return invalid()
  return raw
}
function nullableId(raw:unknown) {return raw===null?'none':'id:'+text(raw)}
function add(map:Map<string,string>,key:string,amount:string) {
  map.set(key,combineDecimals(map.get(key)??'0',amount,'add'))
}
export const falBalance:Adapter={...base,path:routes.balance,source:'fal-account-balance',refreshMetrics:['available_credits'],
  decode(row) {
    text(row.username)
    const credits=object(row.credits)
    return [['available_credits',num(credits.current_balance),{currency:currency(credits.currency)}]]
  }}
type Row=Record<string,unknown>
type Decoder=(rows:Row[],ctx:ReadContext)=>RawMetric[]
function paged(path:string,source:string,list:string,refreshMetrics:string[],decode:Decoder):Adapter {
  const limit=falPageBudget(path)
  return {...base,path,source,history:'day',pageParameter:'cursor',refreshMetrics,allowEmpty:true,
    pagination:{maxRequests:limit,async read(http) {
      let cursor:string|undefined
      const cursors=new Set<string>(),items:Row[]=[]
      for(let i=0;i<limit;i++) {
        const row=object(await http.get(cursor)),page=row[list]
        if(!Array.isArray(page) || page.length>falPageLimit(path) || typeof row.has_more!=='boolean') return invalid()
        const selected=row.selectedEndpoints
        for(const value of page) {
          const item=object(value)
          if((path===routes.modelAnalytics || path===routes.serverlessAnalytics) &&
             (!Array.isArray(selected) || !selected.some(id=>item.endpoint_id===id ||
              (path===routes.serverlessAnalytics && typeof item.endpoint_id==='string' && item.endpoint_id.startsWith(id+'/'))))) return invalid()
          items.push(item)
        }
        if(!row.has_more) {
          if(row.next_cursor!==null) return invalid()
          return {items}
        }
        if(!falCursor(row.next_cursor) || cursors.has(row.next_cursor) || !page.length) return invalid()
        cursor=row.next_cursor
        cursors.add(cursor)
      }
      return invalid()
    }},
    decode(row,ctx) {if(!Array.isArray(row.items)) return invalid();return decode(row.items.map(object),ctx)}
  }
}

const costFields=[['cost_total','cost'],['cost_subtotal','subtotal'],['cost_discount','discount']] as const
const totalsKeys=(mode:string)=>costFields.map(([,key])=>'daily_'+mode+'_usage_'+key)
const modelKeys=['model_usage_quantity','model_unit_price','model_estimated_cost']
const serverlessKeys=['serverless_machine_seconds','serverless_unit_price','serverless_estimated_cost']
const orgKeys=['organization_usage_quantity','organization_estimated_cost']
const usages=(family:'models'|'serverless'|'organization'):Decoder=>(rows,ctx)=>{
  const period=previousUtcDay(ctx.asOf),points:RawMetric[]=[],seen=new Set<string>()
  const sums=new Map<string,Map<string,string>>()
  for(const row of rows) {
    const code=currency(row.currency),unit=text(row.unit),quantity=num(row.quantity),price=num(row.unit_price)
    const amount=num(row.cost_total),subtotal=num(row.cost_subtotal),discount=num(row.cost_discount)
    let resourceId:string
    let keys:string[]
    if(family==='serverless') {
      if(unit!=='second' || typeof row.is_surge!=='boolean') return invalid()
      resourceId=dimensionId('app',nullableId(row.app),nullableId(row.environment),text(row.machine_type),row.is_surge?'surge':'regular',code,price)
      keys=serverlessKeys
    } else {
      const endpoint=text(row.endpoint_id)
      if(family==='organization') {
        if(!['model_apis','serverless','compute'].includes(String(row.product))) return invalid()
        resourceId=dimensionId('team',text(row.username),text(row.product),endpoint,unit,code,price)
        keys=orgKeys
      } else {
        resourceId=dimensionId('model',endpoint,unit,code,price)
        keys=modelKeys
      }
    }
    if(seen.has(resourceId)) return invalid()
    seen.add(resourceId)
    const details={...period,coverage:'resource' as const,resourceId},money={...details,currency:code,quality:'estimated' as const}
    points.push([keys[0]!,quantity,details],[keys.at(-1)!,amount,money])
    if(family!=='organization') points.push([keys[1]!,price,{...details,currency:code}])
    if(family==='models') {
      const bucket=sums.get(code)??new Map<string,string>()
      for(const [id,n] of [['cost',amount],['subtotal',subtotal],['discount',discount]] as const) add(bucket,id,n)
      sums.set(code,bucket)
    }
  }
  for(const [code,group] of sums) for(const [key,value] of group) points.push(['daily_estimated_usage_'+key,value,
    {...period,currency:code,quality:'estimated'}])
  return points
}
const modelUsage=paged(routes.models,'fal-model-usage','summary',[...totalsKeys('estimated'),...modelKeys],usages('models'))
const serverlessUsage=paged(routes.serverless,'fal-serverless-usage','summary',serverlessKeys,usages('serverless'))
const orgUsage=paged(routes.organization,'fal-organization-usage','summary',orgKeys,usages('organization'))

const events=paged(routes.events,'fal-model-events','billing_events',[...totalsKeys('billed'),'daily_billing_events'],(rows,ctx)=>{
  const seen=new Set<string>(),sums=new Map<string,string>(),period=previousUtcDay(ctx.asOf)
  for(const row of rows) {
    const id=text(row.request_id)
    text(row.endpoint_id)
    if(seen.has(id)) return invalid()
    seen.add(id)
    const t=instant(row.timestamp)
    if(t<period.periodStart || t>=period.periodEnd) return invalid()
    num(row.cost_total)
    add(sums,'cost',decimal(num(row.cost_estimate_nano_usd,true)+'e-9'))
    add(sums,'subtotal',num(row.cost_subtotal))
    add(sums,'discount',num(row.cost_discount))
  }
  const result:RawMetric[]=[['daily_billing_events',String(seen.size),period]]
  for(const [key,value] of sums) result.push(['daily_billed_usage_'+key,value,{...period,currency:'USD'}])
  return result
})
function analytics(prefix:'model'|'serverless') {
  const path=prefix==='model'?routes.modelAnalytics:routes.serverlessAnalytics
  const keys=['requests','successful_requests','failed_requests','billable_seconds'].map(suffix=>prefix+'_'+suffix)
  return paged(path,'fal-'+prefix+'-analytics','summary',keys,(rows,ctx)=>{
    const points:RawMetric[]=[],seen=new Set<string>()
    for(const row of rows) {
      const resourceId=dimensionId('endpoint',text(row.endpoint_id))
      if(seen.has(resourceId)) return invalid()
      seen.add(resourceId)
      const details={...previousUtcDay(ctx.asOf),resourceId,coverage:'resource' as const}
      for(const [field,index] of [['request_count',0],['success_count',1],['total_billable_duration',3]] as const) {
        if(row[field]!==undefined) points.push([keys[index]!,num(row[field],index!==3),details])
      }
      if(row.user_error_count!==undefined && row.error_count!==undefined) points.push([keys[2]!,
        combineDecimals(num(row.user_error_count,true),num(row.error_count,true),'add'),details])
    }
    return points
  })
}
export const falReports=[falInvoice,falEstimate,modelUsage,events,analytics('model'),serverlessUsage,analytics('serverless'),orgUsage] as const
