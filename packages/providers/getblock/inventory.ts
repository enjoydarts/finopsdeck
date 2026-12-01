import {ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {fields,hookId,ident,integer,invalid,items,pick,pricingRow,scope} from './data.ts'
export type OffsetKind='tokens'|'dedicated'|'limitless'|'subscriptions'|'pricing'
export type CursorKind='webhooks'|'address_lists'
export type Inventory=OffsetKind|CursorKind
const keys:Record<OffsetKind,string>={tokens:'tokens',dedicated:'nodes',limitless:'nodes',subscriptions:'subscriptions',pricing:'plans'}
const totals:Partial<Record<Inventory,string>>={tokens:'endpoint_tokens',dedicated:'dedicated_nodes',limitless:'limitless_nodes',subscriptions:'subscriptions',webhooks:'webhooks',address_lists:'address_lists'}
const rowFields={
 tokens:['id','name','status','namespace','protocol','network','api','mode','region','addon','dedicated_node_id','limitless_node_id','endpoint','created_at','updated_at'],
 dedicated:['id','name','status','protocol','network','sync_mode','client','region','performance_grade','apis','addons','created_at','updated_at','paid_until','current_period_end','auto_renews'],
 limitless:['id','status','protocol','network','region','mode','rps_limit','grade','apis','paid_until','current_period_end','auto_renews'],
 subscriptions:['id','product_type','product_id','status','period','type','started_at','paid_until','current_period_end'],
 pricing:['id','name','currency','limits','periods'],
 webhooks:['id','name','status','chain','network','trigger_type','filters','confirm_depth','phases','target_url','endpoint_hash','batching','version','created_at','updated_at'],
 address_lists:['id','name','entry_count','version','created_at','updated_at']
}
export function page(raw:unknown,kind:OffsetKind,offset:number){
 const key=keys[kind],row=fields(raw,['total','limit','offset',key]),total=BigInt(integer(row.total)),list=items(row[key])
 if(integer(row.limit)!=='100'||integer(row.offset)!==String(offset)||BigInt(offset)>total||BigInt(list.length)!==(total-BigInt(offset)>100n?100n:total-BigInt(offset)))invalid()
 return {list,total}
}
export function cursorPage(raw:unknown){
 const r=fields(raw,['items','next_cursor']),list=items(r.items,200),next=r.next_cursor
 if(next!==undefined&&(typeof next!=='string'||!/^[!-~]{1,512}$/.test(next)||!list.length))invalid()
 return {list,next:next as string|undefined}
}
const nodeStates=['created','deploying','active','disabled']
const hookStates=['active','paused','paused_auto','paused_plan','paused_no_balance']
const tokenFields=['status','namespace','protocol','network','api','mode','region'] as const
export class InventoryScan{
 readonly seen=new Set<string>()
 readonly points:RawMetric[]=[]
 readonly unknown=new Set<string>()
 readonly tokenCounts=new Map<string,number>()
 readonly hooks:string[]=[]
 readonly resourceIds:string[]=[]
 readonly kind:Inventory
 constructor(kind:Inventory){this.kind=kind}
 add(raw:unknown){
  const k=this.kind,r=fields(raw,rowFields[k])
  const id=ident(r.id)
  if(this.seen.has(id))invalid()
  this.seen.add(id)
  if(k==='tokens'){
   for(const key of tokenFields){
    if(r[key]===undefined){this.unknown.add('endpoint_tokens_by_dimension');continue}
    if(r[key]===''&&key==='mode')continue
    const value=key==='status'?pick(r[key],['active','locked']):ident(r[key]),group='tokens/'+key+'/'+value
    this.tokenCounts.set(group,(this.tokenCounts.get(group)??0)+1)
   }
   return
  }
  if(k==='pricing'){
   const quotes=pricingRow(r);this.points.push(...quotes)
   for(const p of items(r.periods))for(const [field,metric] of [['base','plan_base_quote'],['first_payment','plan_first_quote'],['renewal','plan_renewal_quote']] as const)
    if((p as Record<string,unknown>)[field]===undefined)this.unknown.add(metric)
   return
  }
  if(k==='webhooks'){
   this.hooks.push(hookId(id));this.resourceIds.push('webhook/'+id)
   if(r.status!==undefined)this.points.push(['webhook_state','1',scope('webhook/'+id+'/state/'+pick(r.status,hookStates))])
   else this.unknown.add('webhook_state')
   return
  }
  if(k==='address_lists'){
   if(!/^al_[1-9A-HJ-NP-Za-km-z]{12}$/.test(id))invalid()
   this.resourceIds.push('address-list/'+id)
   if(r.entry_count!==undefined)this.points.push(['address_list_entries',integer(r.entry_count),scope('address-list/'+id)])
   else this.unknown.add('address_list_entries')
   return
  }
  const root=(k==='subscriptions'?'subscription':k)+'/'+id
  this.resourceIds.push(root)
  if(k==='subscriptions'){
   if(r.status!==undefined&&r.product_type!==undefined)this.points.push(['subscription_state','1',scope(root+'/'+pick(r.product_type,['plan','enterprise_plan','request_package'])+'/state/'+pick(r.status,['active','grace_period','cancelled','awaiting_render']))])
   else this.unknown.add('subscription_state')
   return
  }
  if(r.status!==undefined)this.points.push(['node_state','1',scope(root+'/state/'+(k==='dedicated'?pick(r.status,nodeStates):ident(r.status)))])
  else this.unknown.add('node_state')
  if(r.auto_renews!=null){if(typeof r.auto_renews!=='boolean')invalid();this.points.push(['auto_renew',r.auto_renews?'1':'0',scope(root)])}
  else if(r.auto_renews===undefined)this.unknown.add('auto_renew')
  for(const [field,key] of (k==='dedicated'?[['apis','node_apis'],['addons','node_addons']]:[['apis','node_apis']]) as string[][]){
   if(r[field!]===undefined){this.unknown.add(key!);continue}
   const list=items(r[field!]).map(ident)
   if(new Set(list).size!==list.length)invalid()
   this.points.push([key!,String(list.length),scope(root)])
  }
  if(k==='limitless'){
   if(r.rps_limit!==undefined)this.points.push(['node_rps_limit',integer(r.rps_limit),scope(root)])
   else this.unknown.add('node_rps_limit')
  }
 }
 finish(){
  const key=totals[this.kind]
  if(key)this.points.unshift([key,String(this.seen.size)])
  for(const [id,n] of this.tokenCounts)this.points.push(['endpoint_tokens_by_dimension',String(n),scope(id)])
  return this.points
 }
}
export const over=()=>new ProviderError('response_too_large')
export async function rosterHash(ids:readonly string[]){
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(ids.join(',')))
 return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')
}
