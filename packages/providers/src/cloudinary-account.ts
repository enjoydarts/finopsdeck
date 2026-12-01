import {createProviderHttp,decimal,instant,JsonNumber,object,ProviderError,validateCredentials,
  type CollectionPage,type CollectionSource,type Manifest,type ProviderObservation} from '../../plugin-sdk/src/index.ts'
import {cloudinaryBillingPath,cloudinaryPreviousYearPath} from '../../plugin-sdk/src/cloudinary.ts'
import {civilDate} from '../cloudinary/admin.ts'
import {observations,type RawMetric} from './collectors.ts'

const categories=['storage_image','storage_video','storage_raw','transformations_image','transformations_video',
  'bandwidth_image','bandwidth_video','bandwidth_raw']
const families=['credits_used','credit_limit','credit_cycle_breakdown','monthly_cycle_credits_used','monthly_cycle_credit_breakdown']
function invalid():never {throw new ProviderError('invalid_response')}
function quantity(raw:unknown) {
  if(!(raw instanceof JsonNumber)) return invalid()
  const value=decimal(raw)
  return value.startsWith('-') ? invalid() : value
}
function rows(value:unknown) {return Array.isArray(value)?value.map(object):invalid()}
function checked(row:Record<string,unknown>) {
  if(row.error!=null || row.next_cursor!=null || row.has_more===true) invalid()
  return row
}
function cycles(value:unknown) {
  return rows(value).map(row=>{
    checked(row)
    const start=civilDate(row.from_day),end=civilDate(row.to_day)
    if(start>end || Date.parse(end)-Date.parse(start)>=366*86_400_000) invalid()
    return {row,start,end}
  })
}
type Cycle=ReturnType<typeof cycles>[number]
function overlap(left:Cycle,right:Cycle) {return left.start<=right.end && right.start<=left.end}
function disjoint(cycles:Cycle[]) {
  const ordered=cycles.slice().sort((a,b)=>a.start.localeCompare(b.start))
  for(let i=1;i<ordered.length;i++) if(overlap(ordered[i-1]!,ordered[i]!)) invalid()
}
function readCycle(cycle:Cycle,nested:boolean,limit:unknown,day:string):RawMetric[] {
  const {row,start,end}=cycle
  const id='account/'+(nested?'monthly-credit-cycle':'credit-cycle')+'/'+start+'/'+end
  const closed=end<day
  const scope={resourceId:id,coverage:'account' as const,...(closed?{reportedDate:end}:{})}
  const points:RawMetric[]=[]
  if(row.usage!=null) points.push([nested?'monthly_cycle_credits_used':'credits_used',quantity(row.usage),scope])
  if(!closed && !nested && limit!=null) points.push(['credit_limit',quantity(limit),scope])
  function breakdown(value:Record<string,unknown>,prefix:string) {
    checked(value)
    for(const key of categories) if(value[key]!=null) points.push([nested?'monthly_cycle_credit_breakdown':'credit_cycle_breakdown',
      quantity(value[key]),{...scope,coverage:'resource',resourceId:prefix+'/category/'+key}])
  }
  if(row.breakdown!=null) breakdown(object(row.breakdown),id)
  if(row.product_environment_breakdown!=null) {
    const seen=new Set<string>()
    for(const environment of rows(row.product_environment_breakdown)) {
      const cloud=environment.cloud_name
      if(typeof cloud!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(cloud) || seen.has(cloud)) return invalid()
      seen.add(cloud)
      breakdown(environment,id+'/environment/'+cloud)
    }
  }
  return points
}
function decode(manifest:Manifest,asOf:string,payload:unknown,year:string) {
  const day=asOf.slice(0,10),ctx={manifest,asOf,resourceId:'account'}
  const current:ProviderObservation[]=[],archive:ProviderObservation[]=[],parents:Cycle[]=[],months:Cycle[]=[]
  for(const plan of rows(payload)) {
    checked(plan)
    for(const raw of rows(plan.metric_usage)) {
      const metric=checked(raw)
      if(typeof metric.metric!=='string' || !metric.metric) invalid()
      // Cloudinary documents credit attribution. Other contract-specific metrics lack verified units.
      if(metric.metric!=='credit') continue
      const full=cycles(metric.cycles),monthly=metric.monthly_cycles==null?[]:cycles(metric.monthly_cycles)
      if(full.some(c=>c.start.slice(0,4)!==year) || monthly.some(c=>Date.parse(c.end)-Date.parse(c.start)>=31*86_400_000)) invalid()
      parents.push(...full);months.push(...monthly)
      for(const [group,nested] of [[full,false],[monthly,true]] as const) {
        for(const cycle of group) {
          const parent=nested?full.find(p=>p.start<=cycle.start && cycle.end<=p.end):cycle
          if(!parent) invalid()
          if(cycle.start>day) continue
          const values=readCycle(cycle,nested,metric.limit,day)
          if(!values.length) continue
          const points=observations(ctx,values)
          if(cycle.end<day) archive.push(...points)
          else current.push(...points)
        }
      }
    }
  }
  disjoint(parents);disjoint(months)
  return {current,archive,parents}
}

export async function collectCloudinaryAccount(manifest:Manifest,credentials:Record<string,string>,observedAt:string,fetcher:typeof fetch=fetch):Promise<CollectionPage> {
  validateCredentials(manifest,credentials)
  const asOf=instant(observedAt,true),previousYear=String(Number(asOf.slice(0,4))-1)
  const queries=[[cloudinaryBillingPath,'billing_usage',asOf.slice(0,4)],[cloudinaryPreviousYearPath,'billing_usage_previous_year',previousYear]] as const
  const result=await Promise.allSettled(queries.map(async([path,,year])=>decode(manifest,asOf,
    await createProviderHttp(manifest,{auth:'cloudinary',path},credentials,fetcher,undefined,asOf).get(),year)))
  const active=result[0]!,prior=result[1]!
  if(active.status==='fulfilled' && prior.status==='fulfilled' && prior.value.parents.some(p=>active.value.parents.some(c=>overlap(c,p)))) {
    throw new ProviderError('invalid_response',undefined,undefined,queries.map(([,id])=>({id,status:'unavailable',error:'invalid_response'})))
  }
  const current:ProviderObservation[]=[],archive:ProviderObservation[]=[],sources:CollectionSource[]=[]
  let error:ProviderError|undefined,retryAt=0
  for(const [index,item] of result.entries()) {
    const id=queries[index]![1]
    if(item.status==='rejected') {
      const cause=item.reason instanceof ProviderError?item.reason:new ProviderError('upstream_error')
      sources.push({id,status:'unavailable',error:cause.code})
      if(!error || cause.code==='rate_limited' || cause.code==='timeout' || cause.code==='upstream_error') error=cause
      retryAt=Math.max(retryAt,cause.retryAt??0)
      continue
    }
    current.push(...item.value.current)
    archive.push(...item.value.archive)
    sources.push({id,status:item.value.current.length || item.value.archive.length?'available':'no_data'})
  }
  if(result.every(r=>r.status==='rejected') && error) throw new ProviderError(error.code,retryAt || undefined,error.httpStatus,sources)
  return {observations:current,historicalObservations:archive,sources,...(!error?{refreshMetricIds:families.map(key=>'cloudinary.'+key)}:{}),
    ...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
