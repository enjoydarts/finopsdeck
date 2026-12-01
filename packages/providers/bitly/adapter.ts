import {createProviderHttp,instant,object,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,
 type CollectionSource,type Endpoint,type Manifest,type ProviderObservation,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {bitlySources as ids,dayReports} from './definition.ts'
import {bitlyCurrentFeatures,bitlyDayMetric,bitlyFeatureHistory,bitlyInventory,bitlyPlan,bitlyPlatform,guid,hash,invalid} from './data.ts'

const auth='bitly-report-read',orgPath='/v4/organizations/{organization_guid}/',groupPath='/v4/groups/{group_guid}/'
export const bitlyAdapter:Adapter={path:orgPath+'plan_limits',auth,source:ids.plan,
 decode:(raw,ctx)=>bitlyPlan(raw,guid(ctx.resourceId.split('/')[1]),ctx.asOf)}
export async function readBitlyLogin(manifest:Manifest,credentials:Record<string,string>,fetcher:typeof fetch=fetch):Promise<string>{
 validateCredentials(manifest,credentials)
 const raw=object(await createProviderHttp(manifest,{path:'/v4/user',auth},credentials,fetcher).get())
 if(raw.success!==undefined&&raw.success!==true||raw.error!==undefined||raw.message!==undefined||raw.errors!==undefined||
    raw.is_active!==undefined&&raw.is_active!==true||typeof raw.login!=='string'||raw.login.length>256||
    !raw.login||raw.login.trim()!==raw.login||/[\u0000-\u001f\u007f]/.test(raw.login))invalid()
 return raw.login
}

interface Position {day:string; org:number; offset:number; orgHash:string; groupHash:string; complete:boolean; historicalReadable:boolean; historicalDenied:boolean}
function decodeCursor(cursor:string,mode:string):Position{
 const m=/^b2\|([sh])\|(\d{4}-\d\d-\d\d)\|(0|[1-9]\d{0,2})\|(0|[1-9]\d{0,3})\|([0-9a-f]{64})\|(-|[0-9a-f]{64})\|([01])\|([01])([01])$/.exec(cursor)
 if(!m||m[1]!==mode||Number(m[3])>=128||Number(m[4])>=1000||(m[4]==='0')!==(m[6]==='-'))throw new ProviderError('unsupported_cursor')
 return {day:m[2]!,org:Number(m[3]),offset:Number(m[4]),orgHash:m[5]!,groupHash:m[6]!,complete:m[7]==='1',historicalReadable:m[8]==='1',historicalDenied:m[9]==='1'}
}
function encode(mode:string,p:Position){return ['b2',mode,p.day,p.org,p.offset,p.orgHash,p.groupHash,p.complete?'1':'0',(p.historicalReadable?'1':'0')+(p.historicalDenied?'1':'0')].join('|')}
function causeError(cause:unknown){return cause instanceof ProviderError?cause:new ProviderError('invalid_response')}
type Scope=Pick<Endpoint,'bitlyDate'|'bitlyOrganization'|'bitlyGroup'>
export async function collectBitlyPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string,cursor?:string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 asOf=instant(asOf,true)
 const history=date!==undefined,mode=history?'h':'s',position=cursor?decodeCursor(cursor,mode):undefined
 const latest=new Date(Date.parse(asOf)-86400000).toISOString().slice(0,10),day=position?.day??date??latest
 if(instant(day+'T00:00:00Z',true).slice(0,10)!==day||day>latest||date!==undefined&&date!==day)throw new ProviderError('invalid_timestamp')
 const oi=position?.org??0,offset=position?.offset??0,first=!position,receipt=()=>instant(receivedAt?.()??asOf,true)
 let requests=0,complete=position?.complete??true,historicalReadable=position?.historicalReadable??false,historicalDenied=position?.historicalDenied??false
 const points:ProviderObservation[]=[],resources:CollectionResource[]=[],sources:CollectionSource[]=[],errors:ProviderError[]=[],prefixes:string[]=[],refreshResourceMetrics:ResourceMetricRefresh[]=[]
 async function get(path:string,scope:Scope={}){
  if(++requests>16)throw new ProviderError('response_too_large')
  return createProviderHttp(manifest,{path,auth,...scope},credentials,fetcher,undefined,asOf).get()
 }
 function failed(id:string,e:ProviderError){
  sources.push({id,status:'unavailable',error:e.code})
  if(['rate_limited','timeout','upstream_error'].includes(e.code))throw new ProviderError(e.code,e.retryAt,e.httpStatus,sources)
  if(e.httpStatus!==403)errors.push(e)
 }
 function publish(id:string,raw:RawMetric[],at:string,status:CollectionSource['status']=raw.length?'available':'no_data'){
  if(raw.length)points.push(...observations({manifest,resourceId:'account',asOf:at},raw))
  sources.push({id,status})
 }
 function refresh(resourceId:string,keys:string[],readings:RawMetric[]){
  // An omitted field on a returned series leaves its previous value intact. An explicitly empty list covers every family.
  const size=new Set(readings.map(([, ,details])=>details?.resourceId)).size
  const metricIds=keys.filter(key=>readings.filter(([metric])=>metric===key).length===size).map(key=>'bitly.'+key)
  if(metricIds.length)refreshResourceMetrics.push({resourceId,descendants:true,metricIds})
 }
 async function report(id:string,path:string,scope:Scope,decode:(raw:unknown,at:string)=>RawMetric[]|Promise<RawMetric[]>,
  replace?:{resourceId:string;keys:string[]}){
  try{
   const monthly=path.endsWith('/plan_limits')||path.endsWith('/feature_usage'),start=monthly?receipt():undefined
   const raw=await get(path,scope),at=receipt()
   if(start&&start.slice(0,7)!==at.slice(0,7))invalid()
   const readings=await decode(raw,at)
   publish(id,readings,at)
   if(history&&scope.bitlyDate)historicalReadable=true
   if(replace&&!history)refresh(replace.resourceId,replace.keys,readings)
  }
  catch(cause){const e=causeError(cause);if(history&&scope.bitlyDate&&e.httpStatus===403)historicalDenied=true;failed(id,e)}
 }
 let orgs:ReturnType<typeof bitlyInventory>,legacy=false,legacyPlan:RawMetric[]|undefined,legacyAt:string|undefined,legacyCrossing=false
 try{orgs=bitlyInventory(await get('/v4/organizations'))}
 catch(cause){
  const e=causeError(cause)
  if(e.httpStatus!==403||!credentials.organizationId)throw new ProviderError(e.code,e.retryAt,e.httpStatus,[{id:ids.orgs,status:'unavailable',error:e.code}])
  const org=guid(credentials.organizationId)
  failed(ids.orgs,e)
  const before=receipt(),proof=await get(orgPath+'plan_limits',{bitlyOrganization:org})
  legacyAt=receipt();legacyPlan=bitlyPlan(proof,org,legacyAt);legacyCrossing=before.slice(0,7)!==legacyAt.slice(0,7)
  orgs=[{guid:org,active:undefined,tier:undefined}];legacy=true;complete=false
 }
 const orgHash=await hash((legacy?'legacy/':'inventory/')+orgs.map(o=>o.guid).join(','))
 if(position&&(position.orgHash!==orgHash||oi>=orgs.length))throw new ProviderError('unsupported_cursor')
 if(!legacy){
  const readings:RawMetric[]=[]
  if(first&&!history){
   readings.push(['visible_organizations',String(orgs.length)])
   for(const org of orgs){
    const id='organization/'+org.guid
    resources.push({id,name:org.guid})
    if(org.active!==undefined)readings.push(['organization_active',org.active?'1':'0',{resourceId:id}])
    if(org.tier){
     readings.push(['organization_tier','1',{resourceId:id+'/tier/'+org.tier,coverage:'resource'}])
     refreshResourceMetrics.push({resourceId:id+'/tier',descendants:true,metricIds:['bitly.organization_tier']})
    }
   }
  }
  publish(ids.orgs,readings,receipt(),'available')
 }else if(first&&!history)resources.push({id:'organization/'+orgs[0]!.guid,name:orgs[0]!.guid})
 if(first&&!history)await report(ids.platform,'/v4/user/platform_limits',{},bitlyPlatform,{resourceId:'platform',keys:['platform_count','platform_limit']})
 function page(next?:string):CollectionPage{
  const historyAccess=history&&!next&&historicalDenied
  if(historyAccess){
   sources.push({id:'bitly-history-access',status:'unavailable',error:'unauthorized'})
   if(!historicalReadable)throw new ProviderError('unauthorized',undefined,403,sources)
  }
  const error=errors[0]??(historyAccess?new ProviderError('unauthorized'):undefined)
  return {observations:points,sources,...(next?{nextCursor:next}:{}),...(error?{error:error.code}:{}),
   ...(history?{}:{resources,refreshMetricIds:[],refreshResourceMetrics,completedResourcePrefixes:[...prefixes,...(!next&&complete?['organization/']:[])]})}
 }
 const org=orgs[oi]?.guid
 if(!org)return page()
 const orgId='organization/'+org,scope={bitlyOrganization:org},dated={...scope,bitlyDate:day}
 if(!offset){
  if(!history){
   const replace={resourceId:orgId+'/plan',keys:['plan_count','plan_limit']}
   if(legacyCrossing)failed(orgId+'/'+ids.plan,new ProviderError('invalid_response'))
   else if(legacyPlan){publish(orgId+'/'+ids.plan,legacyPlan,legacyAt!);refresh(replace.resourceId,replace.keys,legacyPlan)}
   else await report(orgId+'/'+ids.plan,orgPath+'plan_limits',scope,(v,at)=>bitlyPlan(v,org,at),replace)
  }
  await report(orgId+'/'+ids.orgDay,orgPath+'shorten_counts',dated,v=>bitlyDayMetric(v,day,orgId,'daily_links',true))
 }
 let groups:ReturnType<typeof bitlyInventory>=[]
 try{
  groups=bitlyInventory(await get('/v4/groups',scope),org)
  const readings:RawMetric[]=[]
  if(!offset&&!history){
   prefixes.push(orgId+'/group/')
   readings.push(['visible_groups',String(groups.length),{resourceId:orgId}])
   for(const group of groups){
    const id=orgId+'/group/'+group.guid
    resources.push({id,name:group.guid})
    if(group.active!==undefined)readings.push(['group_active',group.active?'1':'0',{resourceId:id,coverage:'resource'}])
   }
  }
  publish(orgId+'/'+ids.groups,readings,receipt(),'available')
 }catch(cause){const e=causeError(cause);if(history&&e.httpStatus===403)historicalDenied=true;failed(orgId+'/'+ids.groups,e);complete=false}
 const groupHash=await hash(groups.map(g=>g.guid).join(','))
 if(offset&&(position?.groupHash!==groupHash||offset>=groups.length))throw new ProviderError('unsupported_cursor')
 const end=Math.min(groups.length,offset+(offset?2:1))
 for(const {guid:group} of groups.slice(offset,end)){
  const id=orgId+'/group/'+group,scope={bitlyGroup:group},dated={...scope,bitlyDate:day}
  if(!history)await report(id+'/'+ids.current,groupPath+'feature_usage',scope,(v,at)=>bitlyCurrentFeatures(v,group,id,at),{resourceId:id+'/feature',keys:['group_feature_count']})
  await report(id+'/'+ids.history,groupPath+'historical_usage',dated,v=>bitlyFeatureHistory(v,group,id,day))
  for(const [suffix,metric,source] of dayReports)await report(id+'/'+source,groupPath+suffix,dated,v=>bitlyDayMetric(v,day,id,metric,suffix==='shorten_counts'))
 }
 if(end<groups.length)return page(encode(mode,{day,org:oi,offset:end,orgHash,groupHash,complete,historicalReadable,historicalDenied}))
 if(oi+1<orgs.length)return page(encode(mode,{day,org:oi+1,offset:0,orgHash,groupHash:'-',complete,historicalReadable,historicalDenied}))
 return page()
}
