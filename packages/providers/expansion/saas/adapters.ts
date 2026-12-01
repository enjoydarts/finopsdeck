import {decimal,instant,object,previousUtcDay,ProviderError} from '../../../plugin-sdk/src/index.ts'
import {circleciInsights} from '../../circleci/adapter.ts'
import {sumologicStatusAdapter} from '../../sumologic/adapter.ts'
import {segmentWorkspaceCalls} from '../../segment/adapter.ts'
import type {Adapter,RawMetric,ReadContext,SupplementalAdapter} from '../../src/collectors.ts'

function array(value:unknown,max:number):unknown[] {
  if (!Array.isArray(value) || value.length>max) throw new ProviderError('invalid_response')
  return value
}
function seriesId(name:unknown,seen:Set<string>,prefix:string) {
  if (typeof name!=='string' || !name.trim() || name.length>100 || /[\u0000-\u001f\u007f]/.test(name) || seen.has(name)) throw new ProviderError('invalid_response')
  seen.add(name)
  return prefix+'/'+encodeURIComponent(name)
}
function licenses(data:Record<string,unknown>):RawMetric[] {
  const seen=new Set<string>()
  return array(data.licenses,1000).flatMap((item):RawMetric[]=>{
    const row=object(item)
    const resourceId=seriesId(row.id,seen,'license')
    const result:RawMetric[]=[['allocated_seats',row.current_value,{resourceId}]]
    if (row.allocations_available!==null) result.push(['available_seats',row.allocations_available,{resourceId}])
    return result
  })
}
function bitly(data:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  if ('organization/'+data.organization_guid!==ctx.resourceId) throw new ProviderError('invalid_response')
  const seen=new Set<string>()
  return array(data.plan_limits,1000).flatMap((item):RawMetric[]=>{
    const row=object(item)
    const resourceId=seriesId(row.name,seen,'plan')
    return [['plan_count',row.count,{resourceId}],['plan_limit',row.limit,{resourceId}]]
  })
}
function links(data:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  if (data.unit!=='day' || decimal(data.units,true)!=='1') throw new ProviderError('invalid_response')
  const period=previousUtcDay(ctx.asOf)
  const date=period.periodStart.slice(0,10)
  const [entry]=array(data.metrics,1)
  if (!entry) return []
  const row=object(entry)
  if (typeof row.key!=='string' || !(row.key===date || instant(row.key).slice(0,10)===date)) throw new ProviderError('invalid_response')
  return [['daily_links',row.value,{...period,reportedDate:date}]]
}

export const saasAdapters:readonly (readonly [string,Adapter])[]=[
  ['browserstack',{path:'/automate/plan.json',auth:'basic',decode:row=>[
    ['running_sessions',row.parallel_sessions_running],['session_limit',row.parallel_sessions_max_allowed],
    ['queued_sessions',row.queued_sessions],['queue_limit',row.queued_sessions_max_allowed]]}],
  ['saucelabs',{path:'/rest/v1.2/users/{keyId}/concurrency',auth:'basic',decode(data){
    const org=object(object(data.concurrency).organization)
    const current=object(org.current),allowed=object(org.allowed)
    return [['mac_vms_in_use',current.mac_vms],['vms_in_use',current.vms],['mac_vm_limit',allowed.mac_vms],
      ['vm_limit',allowed.vms],['real_device_limit',allowed.rds]]
  }}],
  ['circleci',circleciInsights],
  ['sumologic',sumologicStatusAdapter],
  ['pagerduty',{path:'/licenses',auth:'pagerduty',decode:licenses}],
  ['segment',segmentWorkspaceCalls],
  ['bitly',{path:'/v4/organizations/{organizationId}/plan_limits',auth:'bearer',resourceId:c=>'organization/'+c.organizationId,decode:bitly}]
]
export const saasSupplementalAdapters:readonly (readonly [string,readonly SupplementalAdapter[]])[]=[
  ['bitly',[{path:'/v4/organizations/{organizationId}/shorten_counts?unit=day&units=1',window:'previous_day_unit_reference',history:'day',auth:'bearer',decode:links}]]
]
