import {supabaseObject as object} from './response.ts'
import {decimal,instant,JsonNumber,ProviderError,type CollectionSource} from '../../plugin-sdk/src/index.ts'
import {supabaseProjectRoutes as routes} from '../../plugin-sdk/src/supabase.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {supabaseServiceFields} from '../src/platform-metrics.ts'

export function supabaseCount(value: unknown): string {
  if (!(value instanceof JsonNumber)) throw new ProviderError('invalid_response')
  return decimal(value,true)
}

function positiveInteger(value: unknown): string {
  const number = supabaseCount(value)
  if (number==='0' || BigInt(number)>BigInt(Number.MAX_SAFE_INTEGER)) throw new ProviderError('invalid_response')
  return number
}

function sampleTime(value: unknown,asOf: string): string {
  const timestamp = instant(value)
  if (timestamp>asOf) throw new ProviderError('invalid_response')
  return timestamp
}

const resourceId = (credentials: Readonly<Record<string,string>>) => 'project/' + credentials.projectId
const projectRead = {auth:'bearer',resourceId} as const

export const supabaseAdapter: Adapter = {
  ...projectRead,path:routes.utilization,source:'supabase-disk-util',
  decode(payload,ctx) {
    const metrics = object(object(payload).metrics)
    const details = {providerUpdatedAt:sampleTime(payload.timestamp,ctx.asOf)}
    const used = supabaseCount(metrics.fs_used_bytes)
    const available = supabaseCount(metrics.fs_avail_bytes)
    const total = supabaseCount(metrics.fs_size_bytes)
    // Reserved filesystem blocks can make available space smaller than total minus used.
    if (BigInt(used) + BigInt(available) > BigInt(total)) throw new ProviderError('invalid_response')
    return [['filesystem_used_bytes',used,details],['filesystem_available_bytes',available,details],['filesystem_total_bytes',total,details]]
  }
}

export const supabaseUsageReads: readonly Adapter[] = [
  {
    ...projectRead,path:routes.services,source:'supabase-service-requests',
    decode(payload,ctx) {
      const rows=object(payload).result
      if (!Array.isArray(rows)) throw new ProviderError('invalid_response')
      const timestamps = new Set<string>()
      const start = Date.parse(ctx.asOf)-3_600_000
      const totals = new Map<string,bigint>()
      let latest: {timestamp:string; points:RawMetric[]} | undefined
      for (const raw of rows) {
        const row = object(raw)
        const timestamp = sampleTime(row.timestamp,ctx.asOf)
        if (timestamps.has(timestamp)) throw new ProviderError('invalid_response')
        timestamps.add(timestamp)
        const points = supabaseServiceFields.map(([field,id]): RawMetric =>
          [id,supabaseCount(row[field]),{providerUpdatedAt:timestamp,completeness:'unknown'}])
        if (Date.parse(timestamp)<start) continue
        for (const [id,count] of points) totals.set(id,(totals.get(id) ?? 0n)+BigInt(String(count)))
        if (!latest || timestamp>latest.timestamp) latest={timestamp,points}
      }
      if (!latest) {
        if (timestamps.size) throw new ProviderError('invalid_response')
        return []
      }
      // The endpoint supplies row timestamps, but no authoritative outer period bounds.
      return [...latest.points,...Array.from(totals,([id,value]):RawMetric =>
        ['last_hour_'+id,value.toString(),{providerUpdatedAt:latest.timestamp,completeness:'unknown'}])]
    }
  },
  {
    ...projectRead,path:routes.requests,source:'supabase-api-requests',
    decode(payload) {
      const rows=object(payload).result
      if (!Array.isArray(rows) || rows.length>1) throw new ProviderError('invalid_response')
      return rows.map(row => ['api_requests',supabaseCount(object(row).count),{completeness:'unknown'}])
    }
  },
  {
    ...projectRead,path:routes.disk,source:'supabase-disk-config',
    decode(payload,ctx) {
      const attributes = object(object(payload).attributes)
      if (attributes.type!=='gp3' && attributes.type!=='io2') throw new ProviderError('invalid_response')
      const details = payload.last_modified_at===undefined ? {} : {providerUpdatedAt:sampleTime(payload.last_modified_at,ctx.asOf)}
      const points: RawMetric[] = [['disk_provisioned_gb',positiveInteger(attributes.size_gb),details],
        ['disk_provisioned_iops',positiveInteger(attributes.iops),details]]
      if (attributes.throughput_mibps!==undefined) {
        if (attributes.type!=='gp3') throw new ProviderError('invalid_response')
        points.push(['disk_throughput_bytes_per_second',(BigInt(positiveInteger(attributes.throughput_mibps))*1048576n).toString(),details])
      }
      return points
    }
  },
  {
    ...projectRead,path:routes.autoscale,source:'supabase-disk-autoscale',
    decode(payload) {
      object(payload)
      const fields = [['growth_percent','disk_autoscale_growth_percent'],['min_increment_gb','disk_autoscale_min_gb'],
        ['max_size_gb','disk_autoscale_max_gb']] as const
      return fields.flatMap(([field,id]):RawMetric[] => payload[field]===null ? [] : [[id,positiveInteger(payload[field])]])
    }
  },
  {
    ...projectRead,path:routes.addons,source:'supabase-project-addons',
    decode(payload) {
      object(payload)
      if (!Array.isArray(payload.selected_addons) || !Array.isArray(payload.available_addons)) throw new ProviderError('invalid_response')
      const types = new Set<string>()
      for (const row of payload.selected_addons) {
        const {type,variant} = object(row)
        const selected=object(variant,false,true)
        if (typeof type!=='string' || !/^[a-z][a-z0-9_]*$/.test(type) || types.has(type) ||
          typeof selected.id!=='string' || !selected.id) throw new ProviderError('invalid_response')
        types.add(type)
      }
      return [['selected_addons',String(types.size)]]
    }
  }
]

const limits = new Map<string,readonly [string,readonly string[]]>([
  ['log.retention_days',['log_retention_days',['days']]],
  ['backup.retention_days',['backup_retention_days',['days']]],
  ['function.max_count',['function_count_limit',['count','functions']]],
  ['realtime.max_concurrent_users',['realtime_concurrent_user_limit',['count','users']]]
])

export function supabaseEntitlements(payload: unknown): RawMetric[] {
  const {entitlements}=object(payload)
  if (!Array.isArray(entitlements)) throw new ProviderError('invalid_response')
  const seen=new Set<string>()
  const result:RawMetric[]=[]
  for (const raw of entitlements) {
    const {feature,type,hasAccess,config}=object(raw)
    const {key,type:featureType}=object(feature)
    if (typeof key!=='string' || seen.has(key)) throw new ProviderError('invalid_response')
    seen.add(key)
    const metric=limits.get(key)
    if (!metric) continue
    const {enabled,unit,unlimited,value}=object(config)
    if (type!=='numeric' || featureType!=='numeric' || typeof hasAccess!=='boolean' || typeof enabled!=='boolean' ||
        typeof unlimited!=='boolean') throw new ProviderError('invalid_response')
    // Disabled and unlimited configurations have no finite value to publish.
    if (!hasAccess || !enabled || unlimited) continue
    if (typeof unit!=='string' || !metric[1].includes(unit)) throw new ProviderError('invalid_response')
    const projectDefault=key==='function.max_count' || key==='realtime.max_concurrent_users'
    result.push([metric[0],supabaseCount(value),{quotaLimitKind:'finite',coverage:projectDefault?'resource':'account'}])
  }
  return result
}

const organizationPlans = ['free','pro','team','enterprise','platform'] as const
export function supabasePlan(payload: unknown,nativeId: unknown,resourceId:string): RawMetric[] {
  const {id,plan}=object(payload)
  if (typeof id!=='string' || !id.trim() || id!==nativeId) throw new ProviderError('invalid_response')
  if (plan===undefined) return []
  if (!organizationPlans.some(tier=>tier===plan)) throw new ProviderError('invalid_response')
  return organizationPlans.map(tier=>['organization_plan_active',tier===plan?'1':'0',{resourceId:resourceId+'/plan/'+tier}])
}

const projectMetricFamilies:Readonly<Record<string,readonly string[]>> = {
  'supabase-disk-util':['filesystem_used_bytes','filesystem_available_bytes','filesystem_total_bytes'],
  'supabase-service-requests':supabaseServiceFields.flatMap(([,key])=>[key,'last_hour_'+key]),
  'supabase-api-requests':['api_requests'],
  'supabase-disk-config':['disk_provisioned_gb','disk_provisioned_iops','disk_throughput_bytes_per_second'],
  'supabase-disk-autoscale':['disk_autoscale_growth_percent','disk_autoscale_min_gb','disk_autoscale_max_gb'],
  'supabase-project-addons':['selected_addons']
}
export function supabaseProjectRefresh(resourceId:string,sources:readonly CollectionSource[]) {
  const metricIds=sources.flatMap(source=>source.status==='unavailable' ? [] :
    (projectMetricFamilies[source.id] ?? []).map(key=>'supabase.'+key))
  return metricIds.length ? [{resourceId,metricIds}] : []
}
export const supabaseEntitlementIds = Array.from(limits.values(),([id])=>'supabase.'+id)
