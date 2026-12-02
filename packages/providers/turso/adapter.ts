import {decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,utcCalendarMonth,type CollectionPage} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {tursoOrganizationUsageFields,tursoPlanFields} from '../src/platform-metrics.ts'
import {tursoAccountPaths,tursoDatabasePath} from '../../plugin-sdk/src/turso.ts'
import type {ResourceMetricRefresh} from '../../plugin-sdk/src/types.ts'
function invalid():never {throw new ProviderError('invalid_response')}
function uuid(value:unknown):string {
  if(typeof value!=='string'||!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value)) return invalid()
  return value.toLowerCase()
}
export function checked(value:unknown) {
  const row=object(value)
  const hints=/^(?:errors?|message|(?:is)?partial(?:result)?|(?:is)?truncated|next.*|cursor|hasmore|hasnext(?:page)?|page|pagination|pageinfo|links)$/i
  if(row.success===false||row.complete===false||Object.keys(row).some(key=>hints.test(key.replaceAll('_','')))) invalid()
  return row
}
export function envelope(value:unknown,key:string) {
  const row=object(value)
  if(Object.keys(row).length!==1||!Object.hasOwn(row,key)) return invalid()
  return row[key]
}
function count(value:unknown) {
  if(!(value instanceof JsonNumber)) return invalid()
  return decimal(value,true)
}
const dbFields=['rows_read','rows_written','bytes_synced','storage_bytes'] as const
function databaseReadings(database:Record<string,unknown>,id:string,period:ReturnType<typeof previousUtcDay>,cycle:boolean){
  const points:RawMetric[]=[]
  function record(raw:unknown,prefix:string,resourceId:string) {
    const data=checked(raw)
    if(dbFields.every(field=>data[field]==null)) invalid()
    for(const field of dbFields){
      if(data[field]==null) continue
      const window=cycle?(field==='storage_bytes'?{}:{...period,resetAt:period.periodEnd}):period
      points.push([prefix+field,count(data[field]),{...window,resourceId,coverage:'resource'}])
    }
  }
  record(database.total,cycle?'cycle_database_':'daily_',id)
  if(database.instances!=null){
    if(!Array.isArray(database.instances)) return invalid()
    const seen=new Set<string>()
    for(const value of database.instances){
      const instance=checked(value),instanceId=uuid(instance.uuid)
      if(seen.has(instanceId)) invalid()
      seen.add(instanceId)
      record(instance.usage,cycle?'cycle_instance_':'daily_instance_',id+'/instance/'+instanceId)
    }
  }
  return points
}
function instanceRefresh(id:string,prefix:string):ResourceMetricRefresh {
  return {resourceId:id+'/instance',descendants:true,metricIds:dbFields.map(field=>'turso.'+prefix+field)}
}
export const tursoDatabase:Adapter={
  path:tursoDatabasePath,auth:'bearer',window:'previous_utc_day_from_to',history:'day',source:'turso-database-usage',
  decodeResourceRefresh(payload){
    const database=object(payload.database)
    return Array.isArray(database.instances)?[instanceRefresh('database/'+uuid(database.uuid),'daily_instance_')]:[]
  },
  decode(payload,ctx) {
    const database=checked(envelope(payload,'database')),id='database/'+uuid(database.uuid),period=previousUtcDay(ctx.asOf)
    if(/^database\/[a-f0-9-]{36}$/.test(ctx.resourceId)&&ctx.resourceId!==id) invalid()
    return databaseReadings(database,id,period,false)
  }
}

const account={auth:'bearer',resourceId:(c:Readonly<Record<string,string>>)=>'organization/'+c.organization} as const
const orgUsage:Adapter={
  ...account,path:tursoAccountPaths[0],source:'turso-org-usage',refreshMetrics:tursoOrganizationUsageFields.map(([,key])=>key),
  embeddedReport:{source:'turso-org-database-usage',decode(payload,ctx){
    const {databases}=object(payload.organization)
    if(databases==null) return {metrics:[]}
    if(!Array.isArray(databases)) return invalid()
    const period=utcCalendarMonth(ctx.asOf)
    const ids=new Set<string>()
    const metrics:RawMetric[]=[]
    const instances:ResourceMetricRefresh[]=[]
    for(const entry of databases){
      const database=checked(entry),id='database/'+uuid(database.uuid)
      if(ids.has(id)) invalid()
      ids.add(id)
      metrics.push(...databaseReadings(database,id,period,true))
      if(Array.isArray(database.instances)) instances.push(instanceRefresh(id,'cycle_instance_'))
    }
    const databaseMetrics=dbFields.map(field=>'turso.cycle_database_'+field)
    if(instances.length===databases.length) databaseMetrics.push(...dbFields.map(field=>'turso.cycle_instance_'+field))
    const refresh=[{resourceId:'database',descendants:true as const,metricIds:databaseMetrics}]
    return {metrics,refresh:instances.length===databases.length?refresh:[...refresh,...instances]}
  }},
  decode(payload,ctx){
    const org=checked(envelope(payload,'organization'))
    const quotaAccountId=uuid(org.uuid)
    const usage=checked(org.usage),period=utcCalendarMonth(ctx.asOf)
    const points=tursoOrganizationUsageFields.flatMap(([field,key,,kind]):RawMetric[]=>{
      if(usage[field]==null) return []
      return [[key,count(usage[field]),kind==='period_total'?{...period,resetAt:period.periodEnd,quotaAccountId}:{}]]
    })
    if(!points.length) invalid()
    return points
  }
}
function planName(raw:unknown) {
  if(typeof raw!=='string'||!/^[A-Za-z0-9_-]{1,72}$/.test(raw)) return invalid()
  return raw
}
const plans:Adapter={
  ...account,path:tursoAccountPaths[1],source:'turso-plan-catalog',allowEmpty:true,refreshMetrics:tursoPlanFields.map(([,key])=>key),
  decode(payload,ctx){
    const rows=envelope(payload,'plans')
    if(!Array.isArray(rows)) return invalid()
    const seen=new Set<string>()
    return rows.flatMap((entry):RawMetric[]=>{
      const plan=checked(entry),name=planName(plan.name),quotas=checked(plan.quotas)
      if(seen.has(name)) invalid()
      seen.add(name)
      return tursoPlanFields.flatMap(([field,key]):RawMetric[]=>{
        if(quotas[field]==null) return []
        const value=count(quotas[field])
        return [[key,value,{resourceId:ctx.resourceId+'/plan/'+name,coverage:'resource',quotaLimitKind:value==='0'?'unlimited':'finite'}]]
      })
    })
  }
}
const subscription:Adapter={
  ...account,path:tursoAccountPaths[2],source:'turso-subscription',refreshMetrics:['subscription_active_plan','subscription_overages_enabled'],
  decode(payload,ctx){
    const sub=checked(envelope(payload,'subscription')),name=planName(sub.plan)
    if(sub.timeline!=='monthly'&&sub.timeline!=='yearly'||typeof sub.overages!=='boolean') return invalid()
    return [['subscription_active_plan','1',{resourceId:ctx.resourceId+'/plan/'+name+'/term/'+sub.timeline,coverage:'resource'}],
      ['subscription_overages_enabled',sub.overages?'1':'0']]
  }
}
function amountDue(invoice:Record<string,unknown>) {
  if(Object.hasOwn(invoice,'currency')&&invoice.currency!=='USD'||typeof invoice.amount_due!=='string'||
    !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(invoice.amount_due)) return invalid()
  return decimal(invoice.amount_due)
}
function invoiceList(upcoming:boolean):Adapter {
  return {...account,path:tursoAccountPaths[upcoming?4:3],source:upcoming?'turso-upcoming-invoice':'turso-issued-invoices',allowEmpty:true,
    refreshMetrics:upcoming?['upcoming_invoice_amount']:['issued_invoice_amount','outstanding_invoice_amount'],
    decode(payload,ctx) {
      const rows=envelope(payload,'invoices')
      if(!Array.isArray(rows)||upcoming&&rows.length>1) return invalid()
      const seen=new Set<string>()
      return rows.map((entry):RawMetric=>{
        const invoice=checked(entry),value=amountDue(invoice)
        for(const key of ['due_date','paid_at','payment_failed_at']){
          if(invoice[key]!=null){
            const timestamp=instant(invoice[key])
            if(key!=='due_date'&&timestamp>ctx.asOf) invalid()
          }
        }
        if(upcoming) return ['upcoming_invoice_amount',value,{currency:'USD',quality:'estimated'}]
        const number=invoice.invoice_number
        if(typeof number!=='string'||number.trim()!==number||!number.length||new TextEncoder().encode(number).length>128||
          !number.isWellFormed()||/[\x00-\x1f\x7f]/.test(number)||seen.has(number)) return invalid()
        seen.add(number)
        return ['issued_invoice_amount',value,{currency:'USD',resourceId:ctx.resourceId+'/invoice/'+encodeURIComponent(number),coverage:'resource'}]
      })
    }}
}
export const tursoReports=[orgUsage,plans,subscription,invoiceList(false),invoiceList(true)]

export function applyTursoSubscription(page:CollectionPage):CollectionPage {
  const complete=(id:string)=>page.sources?.some(s=>s.id===id&&s.status!=='unavailable')
  if(!complete('turso-subscription')) return page
  const subscription=page.observations.find(p=>p.metricId==='turso.subscription_active_plan')
  if(!subscription) return page
  const selected=subscription.resourceId
  const nativePlan=selected.slice(0,selected.lastIndexOf('/term/')),organization=nativePlan.slice(0,nativePlan.lastIndexOf('/plan/'))
  const overages=page.observations.find(p=>p.metricId==='turso.subscription_overages_enabled'&&p.resourceId===organization)
  const plan=overages?.value==='1'?nativePlan.replace(/_overages$/,''):nativePlan
  const ids=new Map(tursoPlanFields.map(([,key])=>['turso.'+key,'turso.active_'+key]))
  const active=page.observations.flatMap(p=>{
    const metricId=ids.get(p.metricId)
    if(p.resourceId!==plan||!metricId) return []
    const matched=/^turso\.plan_(rows_read|rows_written|bytes_synced)_limit$/.exec(p.metricId)
    const used=matched && page.observations.find(o=>o.metricId==='turso.organization_'+matched[1]&&o.resourceId===organization&&
      o.periodStart && o.periodEnd && [p,subscription].every(current=>current.observedAt>=o.periodStart!&&current.observedAt<o.periodEnd!))
    const period=used?{periodStart:used.periodStart,periodEnd:used.periodEnd,resetAt:used.resetAt}:{}
    return [{...p,...period,metricId,resourceId:organization,coverage:'account' as const}]
  })
  return {...page,observations:[...page.observations,...active],refreshMetricIds:[...(page.refreshMetricIds??[]),...ids.values()]}
}
