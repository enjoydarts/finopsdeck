import {combineDecimals,decimal,JsonNumber,object,previousUtcDay,ProviderError,type Unit} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'

const dated={auth:'bearer',window:'previous_utc_day_dates_from_to',history:'day',allowEmpty:true} as const
const usd={currency:'USD'} as const
const invalid=():never=>{throw new ProviderError('invalid_response')}
function numeric(value:unknown,nonnegative=false) {
  if(!(value instanceof JsonNumber)) return invalid()
  const n=decimal(value)
  return nonnegative && n.startsWith('-') ? invalid() : n
}
function slug(value:unknown):string {
  if(typeof value!=='string' || !/^[a-z0-9][a-z0-9_-]{0,95}$/.test(value)) return invalid()
  return value
}
function token(value:unknown):string {
  if(typeof value!=='string'||value.length>100 || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) return invalid()
  return value
}
function unique(seen:Set<string>,value:string) {
  if(seen.has(value)) invalid()
  seen.add(value)
}
function confirmCurrency(row:Record<string,unknown>) {
  if(Object.hasOwn(row,'currency') && row.currency!=='USD') invalid()
}
function unpaginated(payload:Record<string,unknown>) {
  if (!Array.isArray(payload.data) || payload.has_more === true || payload.next_page != null) return invalid()
  for (const field of ['links','pagination']) {
    if (payload[field] != null && object(payload[field]).next != null) return invalid()
  }
  return payload.data
}
function checkedDate(payload:Record<string,unknown>,day:string) {
  const meta=object(payload.meta)
  if(meta.from!==day||meta.to!==day) return invalid()
  unpaginated(payload)
  confirmCurrency(payload)
  confirmCurrency(meta)
  return meta
}
function dayLabel(ctx:ReadContext) {return previousUtcDay(ctx.asOf).periodStart.slice(0,10)}
const nativeUnits=new Map<string,Unit>([['bytes','bytes'],['GB','gigabytes'],['day','days'],['days','days'],['count','count'],
  ['monitor','count'],['responder license','count'],['second','seconds'],['seconds','seconds'],['minute','minutes'],['minutes','minutes'],
  ['hour','hours'],['hours','hours'],['request','requests'],['requests','requests'],['token','tokens'],['tokens','tokens']])
function nativeUnit(unit:string|null,value:string):Unit {
  const result=unit?nativeUnits.get(unit):undefined
  if(value.includes('.') && (result==='bytes'||result==='days'||result==='count'||result==='requests'||result==='tokens')) return 'units'
  return result??'units'
}
interface Dimension {product:string; name:string; unit:string}
function overview(payload:Record<string,unknown>,day:string) {
  checkedDate(payload,day)
  const seen=new Set<string>()
  const dimensions:Dimension[]=[]
  const costs:RawMetric[]=[]
  let total='0'
  for(const raw of payload.data as unknown[]){
    const row=object(raw), product=slug(row.id), attrs=object(row.attributes)
    unique(seen,product)
    confirmCurrency(row)
    if(row.type!=='usage_product'||!Array.isArray(attrs.dimensions)||!attrs.dimensions.length) return invalid()
    confirmCurrency(attrs)
    const names=new Set<string>()
    for(const rawDimension of attrs.dimensions){
      const d=object(rawDimension), name=slug(d.name), unit=token(d.unit)
      unique(names,name)
      if(name==='cost' && unit!=='$') return invalid()
      dimensions.push({product,name,unit})
    }
    if(dimensions.at(-1)?.name!=='cost' || !names.has(slug(attrs.default_dimension))) return invalid()
    const cost=numeric(attrs.cost)
    costs.push(['previous_day_product_cost',cost,{...usd,reportedDate:day,resourceId:dimensionId('product',product)}])
    total=combineDecimals(total,cost,'add')
  }
  if(costs.length) costs.push(['previous_day_account_cost',total,{...usd,resourceId:'account',coverage:'account',completeness:'complete',reportedDate:day}])
  return {costs,dimensions}
}
export const betterstackOverview:Adapter={...dated,path:'/api/v2/usage',source:'betterstack-usage-overview',
  refreshMetrics:['previous_day_product_cost','previous_day_account_cost'],decode(payload,ctx){return overview(payload,dayLabel(ctx)).costs}}

function itemRows(payload:Record<string,unknown>,dim:Dimension,day:string,isLogs=false):RawMetric[] {
  const meta=checkedDate(payload,day)
  if(meta.product!==dim.product||meta.dimension!==dim.name||meta.resolution!=='day'||meta.unit!==dim.unit) return invalid()
  const seen=new Set<string>(), points:RawMetric[]=[]
  let total='0'
  for(const raw of payload.data as unknown[]){
    const row=object(raw), attrs=object(row.attributes)
    confirmCurrency(row)
    confirmCurrency(attrs)
    if(row.type!=='usage_'+dim.product+'_'+dim.name+'_item'||!Array.isArray(attrs.values)||attrs.values.length!==1) return invalid()
    const id=token(row.id), value=object(attrs.values[0]); unique(seen,id)
    if(value.date!==day||value.finalized!==true) return invalid()
    confirmCurrency(value)
    const money=dim.unit==='$'
    const n=numeric(value.value,!money)
    const scope={reportedDate:day,resourceId:dimensionId('item',dim.product,dim.name,dim.unit,id)}
    if(isLogs){
      if(n.includes('.')) return invalid()
      total=combineDecimals(total,n,'add')
      points.push(['previous_day_log_source_bytes',n,scope])
    } else if(money) points.push(['previous_day_item_cost',n,{...scope,...usd}])
    else points.push(['previous_day_item_quantity',n,{...scope,unit:nativeUnit(dim.unit,n)}])
  }
  if(isLogs&&points.length) points.unshift(['previous_day_log_bytes',total,{reportedDate:day}])
  return points
}
const logDimension:Dimension={product:'logs',name:'volume',unit:'bytes'}
export const betterstackLogs:Adapter={...dated,path:'/api/v2/usage/logs?dimension=volume&resolution=day',source:'betterstack-log-volume',
  refreshMetrics:['previous_day_log_bytes','previous_day_log_source_bytes'],decode(payload,ctx){return itemRows(payload,logDimension,dayLabel(ctx),true)}}
const detailBudget=12
export const betterstackDetails:Adapter={...dated,path:'/api/v2/usage',source:'betterstack-usage-details',pageParameter:'betterstack_dimension',
  refreshMetrics:['previous_day_item_quantity','previous_day_item_cost'],pagination:{maxRequests:1+detailBudget,async read(http){
    const first=object(await http.get()), meta=object(first.meta)
    if(typeof meta.from!=='string'||!/^\d{4}-\d\d-\d\d$/.test(meta.from)) return invalid()
    const dimensions=overview(first,meta.from).dimensions.filter(d=>d.unit!=='text' && !(d.product==='logs'&&d.name==='volume'&&d.unit==='bytes'))
    if(dimensions.length>detailBudget) return invalid()
    const reports=[]
    for(let start=0;start<dimensions.length;start+=2){
      const batch=await Promise.allSettled(dimensions.slice(start,start+2).map(async dimension=>({
        dimension,payload:await http.get(dimension.product+'/'+dimension.name)
      })))
      for(const result of batch){
        if(result.status==='rejected')throw result.reason
        reports.push(result.value)
      }
    }
    return {first,reports}
  }},decode(payload,ctx){
    const day=dayLabel(ctx)
    checkedDate(object(payload.first),day)
    if(!Array.isArray(payload.reports)) return invalid()
    return payload.reports.flatMap(({dimension,payload})=>itemRows(object(payload),dimension,day))
  }}
export const betterstackPricing:Adapter={path:'/api/v2/pricing',auth:'bearer',source:'betterstack-pricing',allowEmpty:true,
  refreshMetrics:['included_quantity','included_spend','plan_price','price_quantity'],decode(payload){
    const data=unpaginated(payload)
    const seen=new Set<string>()
    return data.flatMap((raw):RawMetric[]=>{
      const row=object(raw), attrs=object(row.attributes), id=dimensionId('price',row.id)
      unique(seen,id)
      if(row.type!=='price'||attrs.currency!=='USD'||(attrs.in_effect!==undefined && typeof attrs.in_effect!=='boolean'))return invalid()
      if(attrs.in_effect===false)return []
      const unit=attrs.unit===null?null:token(attrs.unit), period=attrs.period===null?'once':token(attrs.period)
      if(!['once','month','30 days','year'].includes(period)) return invalid()
      const scope={resourceId:dimensionId(id,unit??'flat',period)}
      const points:RawMetric[]=[]
      if(attrs.price!==null)points.push(['plan_price',numeric(attrs.price,true),{...scope,...usd}])
      if(attrs.quantity!==null){const n=numeric(attrs.quantity,true);points.push(['price_quantity',n,{...scope,unit:nativeUnit(unit,n)}])}
      if(attrs.included!==null){
        const n=numeric(attrs.included,true), includedUnit=attrs.included_unit===undefined?unit:token(attrs.included_unit)
        const resourceId=dimensionId(id,includedUnit??'flat',period)
        if(includedUnit==='USD'||includedUnit==='$')points.push(['included_spend',n,{resourceId,...usd}])
        else if(includedUnit!==null)points.push(['included_quantity',n,{resourceId,unit:nativeUnit(includedUnit,n)}])
      }
      return points
    })
  }}
