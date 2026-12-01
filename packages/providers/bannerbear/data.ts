import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {aiKeys,regularKeys,type Inventory} from './definition.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
function fields(v:unknown,allow:readonly string[]){
 const row=object(v)
 if(Object.keys(row).some(key=>!allow.includes(key)))invalid()
 return row
}
function native(v:unknown,integer=true){
 if(!(v instanceof JsonNumber))invalid()
 const n=decimal(v,integer)
 if(n.startsWith('-'))invalid()
 return n
}
function uid(v:unknown){
 if(typeof v!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(v))invalid()
 return v
}
function profile(v:unknown){return fields(v,['created_at','uid','plan','quota','ai_quota','workspace','api_key'])}
export function bannerbearWorkspaceId(v:unknown){return uid(profile(v).uid)}
export function bannerbearV5Account(v:unknown){
 const row=profile(v),workspaceId=uid(row.uid)
 return {workspaceId,regular:row.quota,ai:row.ai_quota,apiKey:row.api_key}
}
export function readScopes(v:unknown):readonly string[]{
 const scopes=fields(v,['name','scopes','allowed_origins']).scopes
 if(!Array.isArray(scopes)||scopes.length>128||scopes.some(s=>typeof s!=='string'||!/^\w{1,64}:(?:read|write)$/.test(s))||new Set(scopes).size!==scopes.length)invalid()
 return scopes
}
export function readQuota(raw:unknown,ai=false):RawMetric[]{
 const row=fields(raw,['max','current','remaining']),keys=ai?aiKeys:regularKeys,out:RawMetric[]=[]
 for(const [i,key] of ['current','max','remaining'].entries()){
  if(row[key]===undefined)continue
  out.push([keys[i]!,native(row[key],!ai||key==='max')])
 }
 if(!out.length)invalid()
 return out
}
export function legacyAccount(v:unknown){
 return fields(v,['created_at','uid','paid_plan_name','api_usage','api_quota','current_project'])
}
export function legacyCredits(row:Record<string,unknown>):RawMetric[]{
 const out:RawMetric[]=[]
 if(row.api_usage!==undefined)out.push(['used_credits',native(row.api_usage)])
 if(row.api_quota!==undefined)out.push(['credit_limit',native(row.api_quota)])
 if(!out.length)invalid()
 return out
}
export function legacyCurrent(raw:unknown):RawMetric[]{
 if(raw==null)return []
 const project=fields(raw,['name','templates'])
 return project.templates===undefined?[]:[['current_project_templates',native(project.templates),{resourceId:'project/current'}]]
}
const rowFields:Record<Inventory,readonly string[]>={
 image_templates:['uid','name','description','tags','width','height','responsive','preview','ui_write_access','api_write_access','config','created_at'],
 animation_templates:['uid','name','description','tags','width','height','frame_rate','duration_seconds','preview','ui_write_access','api_write_access','config','created_at'],
 workflows:['uid','name','description','tags','inputs','steps','outputs','ui_write_access','api_write_access','created_at'],
 instant_urls:['uid','name','template','template_version','mode','security','status','scale','rate_limit','max_renders','render_count','expires_at','base_url','sample_url','created_at'],
 assets:['uid','url','mime_type','size','created_at'],
 projects:['uid','name','self','created_at','templates','image_proxy','web_sessions']
}
export class InventoryScan{
 readonly seen=new Set<string>()
 readonly points:RawMetric[]=[]
 assetBytes=0n
 readonly incomplete=new Set<string>()
 append(kind:Inventory,payload:unknown,workspaceId:string|undefined,receipt:string){
  if(!Array.isArray(payload)||payload.length>25)invalid()
  for(const raw of payload){
   const row=fields(raw,rowFields[kind]),id=uid(row.uid)
   if(this.seen.has(id))invalid()
   this.seen.add(id)
   if(row.created_at!=null&&Date.parse(instant(row.created_at))>Date.parse(receipt))invalid()
   if(kind==='assets'){
    if(row.size===undefined)this.incomplete.add('asset_bytes')
    else this.assetBytes+=BigInt(native(row.size))
   }else if(kind==='instant_urls'){
    const scope={resourceId:'workspace/'+workspaceId+'/instant-url/'+id,coverage:'resource' as const}
    if(row.render_count===undefined)this.incomplete.add('instant_url_renders')
    else this.points.push(['instant_url_renders',native(row.render_count),scope])
    if(row.max_renders===undefined)this.incomplete.add('instant_url_render_limit')
    if(row.max_renders!=null)this.points.push(['instant_url_render_limit',native(row.max_renders),scope])
   }else if(kind==='projects'){
    const scope={resourceId:'project/'+id}
    if(row.templates===undefined)this.incomplete.add('project_templates')
    else this.points.push(['project_templates',native(row.templates),scope])
    for(const [field,key] of [['image_proxy','project_image_proxy_enabled'],['web_sessions','project_web_sessions_enabled']] as const){
     if(row[field]===undefined){this.incomplete.add(key);continue}
     if(typeof row[field]!=='boolean')invalid()
     this.points.push([key,row[field]?'1':'0',scope])
    }
   }
  }
  return payload.length<25
 }
 finish(kind:Inventory,workspaceId:string|undefined):RawMetric[]{
  const scope={resourceId:kind==='projects'?'account':'workspace/'+workspaceId,coverage:kind==='projects'?'account' as const:'resource' as const}
  const result:RawMetric[]=[[kind==='projects'?'visible_projects':kind,String(this.seen.size),scope],...this.points]
  if(kind==='assets'&&!this.incomplete.has('asset_bytes'))result.push(['asset_bytes',this.assetBytes.toString(),scope])
  return result
 }
}
