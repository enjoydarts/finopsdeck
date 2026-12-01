import {combineDecimals,decimal,JsonNumber,object,previousUtcDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import {brightDataCostViews,brightDataExport} from '../../plugin-sdk/src/brightdata-usage.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'

const usd={currency:'USD'} as const
const base={auth:'bearer',optionalPermission:true} as const
function invalid():never {throw new ProviderError('invalid_response')}
function number(raw:unknown,whole=false) {
  if (!(raw instanceof JsonNumber)) return invalid()
  return decimal(raw,whole)
}
function positiveOrZero(raw:unknown,whole=false) {
  const amount=number(raw,whole)
  return amount.startsWith('-') ? invalid() : amount
}
function flag(raw:unknown) {
  if(typeof raw!=='boolean') return invalid()
  return raw?'1':'0'
}
function array(raw:unknown):unknown[] {return Array.isArray(raw)?raw:invalid()}
function checkUsd(row:Record<string,unknown>) {
  if(Object.hasOwn(row,'currency') && row.currency!=='USD') invalid()
}
export const brightdataStatus:Adapter={
  ...base,path:'/status',source:'brightdata-status',allowEmpty:true,
  decode:()=>[],
  decodeBillingAccountId(row) {
    if(typeof row.customer!=='string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(row.customer)) return invalid()
    return row.customer
  }
}
const balanceFields=['balance','credit','prepayment','pending_costs'] as const
export const brightdataBalance:Adapter={
  ...base,path:'/customer/balance',source:'brightdata-balance',refreshMetrics:balanceFields,
  decode(row) {
    checkUsd(row)
    const points=balanceFields.flatMap((key):RawMetric[]=>Object.hasOwn(row,key)?[[key,number(row[key]),usd]]:[])
    if (!points.length) return invalid()
    return points
  }
}
const creditFields=[['included_credits','free_credit_limit'],['used_credits','free_credits_used'],['left_credits','free_credits_left']] as const
export const brightdataFree:Adapter={
  ...base,path:'/trials/free_tier',source:'brightdata-free-tier',refreshMetrics:['free_tier_enabled',...creditFields.map(([,id])=>id)],
  decode(row) {
    const enabled=flag(row.is_enabled)
    const result:RawMetric[]=[['free_tier_enabled',enabled]]
    for(const [field,key] of creditFields) {
      const amount=number(row[field],true)
      if(enabled==='0' && amount!=='0') return invalid()
      result.push([key,amount])
    }
    return result
  }
}
const rechargeMetrics=['regular_recharge_available','regular_recharge_enabled','dataset_recharge_available','dataset_recharge_enabled',
  'recharge_amount','recharge_threshold','recharge_minimum','recharge_maximum'] as const
export const brightdataRecharge:Adapter={
  ...base,path:'/billing/autorecharge',source:'brightdata-auto-recharge',refreshMetrics:rechargeMetrics,
  decode(row) {
    checkUsd(row)
    const regular=object(row.regular),dataset=object(row.dataset)
    checkUsd(regular)
    const limits=object(regular.limits)
    checkUsd(limits)
    const minimum=number(limits.min_amount,true),maximum=number(limits.max_amount,true)
    if(combineDecimals(maximum,minimum,'subtract').startsWith('-')) return invalid()
    const result:RawMetric[]=[['regular_recharge_available',flag(regular.available)],['regular_recharge_enabled',flag(regular.enabled)],
      ['dataset_recharge_available',flag(dataset.available)],['dataset_recharge_enabled',flag(dataset.enabled)],
      ['recharge_minimum',minimum,usd],['recharge_maximum',maximum,usd]]
    if(regular.enabled) {
      result.push(['recharge_amount',number(regular.amount,true),usd],['recharge_threshold',positiveOrZero(regular.threshold),usd])
    } else if(regular.amount!==null || regular.threshold!==null) return invalid()
    return result
  }
}

const priceUnits=new Set(['gb','req','compute_hour','record','total','files_archive','files_cache','req_content','block','page_load'])
export const brightdataPricing:Adapter={
  ...base,path:'/pricing_plans',source:'brightdata-pricing',refreshMetrics:['plan_monthly_commitment','plan_unit_price'],
  decode(row) {
    checkUsd(row)
    const plans=array(row.plans).map(object)
    const current=plans.filter(plan=>flag(plan.is_current)==='1')
    if(current.length!==1) return invalid()
    const plan=current[0]!
    checkUsd(plan)
    const planId=dimensionId('plan',plan.id)
    const result:RawMetric[]=[['plan_monthly_commitment',positiveOrZero(plan.precommit),{...usd,resourceId:planId}]]
    const seen=new Set<string>()
    for(const [key,item] of Object.entries(object(plan.product_prices))) {
      const product=object(item)
      checkUsd(product)
      for(const raw of array(product.price_groups)) {
        const group=object(raw)
        checkUsd(group)
        for(const [unit,rawPrice] of Object.entries(object(group.prices))) {
          if(!priceUnits.has(unit)) continue
          const resourceId=dimensionId(planId,key,group.name,unit==='req'?'1000_requests':unit)
          if(seen.has(resourceId)) return invalid()
          seen.add(resourceId)
          result.push(['plan_unit_price',positiveOrZero(rawPrice),{...usd,resourceId,coverage:'resource'}])
        }
      }
    }
    return result
  }
}

export const brightdataCosts:Adapter[]=brightDataCostViews.map(([view,metric])=>({
  ...base,path:'/costs/export/json',history:'day',allowEmpty:true,source:'brightdata-cost-'+view.replaceAll('_','-'),
  refreshMetrics:view==='products'?['daily_cost',metric]:[metric],
  json:asOf=>brightDataExport(view,asOf),
  decode(row,ctx) {
    const period=previousUtcDay(ctx.asOf)
    const date=period.periodStart.slice(0,10)
    if(Object.keys(row).some(key=>key!==date)) return invalid()
    if(!Object.hasOwn(row,date)) return []
    const result:RawMetric[]=[]
    let sum='0'
    for(const [id,raw] of Object.entries(object(row[date]))) {
      const amount=number(raw)
      const resourceId=dimensionId(view==='products'?'product':view,id)
      if(view==='products') sum=combineDecimals(sum,amount,'add')
      result.push([metric,amount,{...usd,...period,resourceId,coverage:'resource'}])
    }
    if(view==='products' && result.length) {
      result.unshift(['daily_cost',sum,{...usd,...period,resourceId:'account',coverage:'account',completeness:'complete',quality:'actual',
        costEvidence:{billedCost:sum}}])
    }
    return result
  }
}))
export const brightdataReports=[brightdataStatus,brightdataFree,brightdataPricing,brightdataRecharge,...brightdataCosts]
