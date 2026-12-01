import {combineDecimals,instant,ProviderError,type ProviderContext} from '../../plugin-sdk/src/index.ts'
import {aimlapiLedgerMaxPages,aimlapiLedgerPageSize,aimlapiNextLedgerCursor} from '../../plugin-sdk/src/aimlapi-reads.ts'
import type {RawMetric} from '../src/collectors.ts'
import {invalid,modelId,quantity,row} from './data.ts'

const types=['PAYMENT','BONUS','REFUND','ADJUSTMENT','MODEL_USAGE','CREDITS_EXPIRED','INIT']
const amounts=()=>({usd:'0',credits:'0',count:0})
type Amounts=ReturnType<typeof amounts>
function add(total:Amounts,usd:string,credits:string){
 total.usd=combineDecimals(total.usd,usd,'add')
 total.credits=combineDecimals(total.credits,credits,'add')
 total.count++
}

export async function ledger(http:ProviderContext['http'],day:string,kind:'model-charges'|'movements',account?:string):Promise<RawMetric[]>{
 const charge=kind==='model-charges'
 if(charge&&!account)invalid()
 const start=instant(day+'T00:00:00Z'),end=new Date(Date.parse(start)+86400000).toISOString()
 const period={periodStart:start,periodEnd:end,reportedDate:day},all=amounts()
 const groups=new Map<string,Amounts>(),seen=new Set<string>(),cursors=new Set<string>(),unreferencedCharges=new Set<string>()
 let cursor:string|undefined,priorDate:string|undefined,boundary=new Set<string>()
 for(let page=0;page<(charge?aimlapiLedgerMaxPages:2);page++){
  const data=row(await http.get(cursor),['data','pagination'])
  row(data.pagination,['has_more','next_cursor'])
  const next=aimlapiNextLedgerCursor(data)
  if(!Array.isArray(data.data)||data.data.length>aimlapiLedgerPageSize||next&&(!data.data.length||cursors.has(next)))invalid()
  const fingerprints=new Set<string>()
  for(const entry of data.data){
   const item=row(entry,['created_at','direction','type','amount','model','reference_id'])
   const posted=instant(item.created_at),direction=item.direction,type=item.type
   if(posted<start||posted>=end||priorDate!==undefined&&posted>priorDate||
    direction!=='TOPUP'&&direction!=='CHARGE'||typeof type!=='string'||!types.includes(type)||
    charge&&(direction!=='CHARGE'||type!=='MODEL_USAGE'))invalid()
   priorDate=posted
   const amount=row(item.amount,['usd','credits']),usd=quantity(amount.usd),credits=quantity(amount.credits,true)
   if(usd==='0'&&credits==='0')invalid()
   const model=item.model===null?undefined:modelId(item.model)
   if(model&&(direction!=='CHARGE'||type!=='MODEL_USAGE'))invalid()
   if(item.reference_id!==null){
    if(typeof item.reference_id!=='string'||!item.reference_id.trim()||item.reference_id.length>512)invalid()
    const ref=JSON.stringify([direction,type,item.reference_id])
    if(seen.has(ref))invalid()
    seen.add(ref)
   }
   // Entries without reference IDs cannot disambiguate an overlap at the page boundary.
   const fingerprint=JSON.stringify([posted,direction,type,usd,credits,model,item.reference_id])
   if(boundary.has(fingerprint)||charge&&item.reference_id===null&&unreferencedCharges.has(fingerprint))invalid()
   if(charge&&item.reference_id===null)unreferencedCharges.add(fingerprint)
   fingerprints.add(fingerprint)
   add(all,usd,credits)
   const scope=charge?(model?'model/'+model:undefined):'movement/'+direction.toLowerCase()+'/'+type.toLowerCase()
   if(scope){
    const subtotal=groups.get(scope)??amounts()
    add(subtotal,usd,credits);groups.set(scope,subtotal)
   }
  }
  if(!next){
   const points:RawMetric[]=charge?[
    ['daily_reported_model_cost',all.usd,{...period,currency:'USD',coverage:'account',completeness:'complete',costEvidence:{billingAccountId:account!}}],
    ['daily_model_charge_credits',all.credits,period],['daily_model_charges',String(all.count),period]
   ]:[]
   for(const [resourceId,total] of groups){
    const details={...period,resourceId}
    if(charge)points.push(['daily_model_charge_amount',total.usd,{...details,currency:'USD'}])
    else points.push(['daily_wallet_movement_amount',total.usd,{...details,currency:'USD'}],['daily_wallet_movement_credits',total.credits,details],
     ['daily_wallet_movements',String(total.count),details])
   }
   return points
  }
  cursors.add(next);cursor=next;boundary=fingerprints
 }
 throw new ProviderError('response_too_large')
}
