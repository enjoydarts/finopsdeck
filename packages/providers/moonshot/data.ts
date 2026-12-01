import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import {moonshotOrgId} from '../../plugin-sdk/src/ai-account-reads.ts'
import {dimensionId} from '../src/usage-quantities.ts'
import type {RawMetric} from '../src/collectors.ts'
import {counters,projectCaps} from './definition.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
export function report(input:unknown){
 const row=object(input)
 for(const [name,value] of Object.entries(row)){
  const key=name.toLowerCase().replace(/[_-]/g,'')
  if(['error','errors','partial','ispartial','incomplete','isincomplete','truncated','istruncated','hasnextpage','pagination','links',
   'nextcursor','nextpagetoken','totalcount','continuation','warnings'].includes(key)&&value!=null&&value!==false&&!(Array.isArray(value)&&value.length===0)||
   ['success','ok','iscomplete'].includes(key)&&value===false)invalid()
 }
 return row
}
// Integer amounts in admin responses are provider int64/uint64 milli-cent or milli-fen.
function integer(value:unknown,signed=false,wide=false){
 if(!(value instanceof JsonNumber))invalid()
 const v=decimal(value)
 if(!/^-?\d+$/.test(v))invalid()
 const n=BigInt(v)
 if(n<(signed?-(1n<<63n):0n)||n>(1n<<(wide?64n:63n))-1n)invalid()
 return v
}
function money(v:string){return decimal(v+'e-5')}
function funds(value:unknown){
 if(!(value instanceof JsonNumber))invalid()
 return decimal(value)
}
function add(a:string,b:string){return decimal(combineDecimals(a,b,'add'))}
function sumMatches(a:string,b:string,total:string){if(add(a,b)!==total)invalid()}
function regionCurrency(region:string){return region==='china'?'CNY':'USD'}
export function inferenceBalance(body:unknown,region:string):RawMetric[]{
 const r=report(body)
 if(r.status!==true||integer(r.code)!=='0')invalid()
 const b=report(r.data),available=funds(b.available_balance)
 const also=(key:string)=>Object.hasOwn(b,key)?funds(b[key]):undefined
 const cash=also('cash_balance'),voucher=also('voucher_balance')
 if(voucher?.startsWith('-'))invalid()
 if(cash!==undefined&&voucher!==undefined&&available!==(cash.startsWith('-')?voucher:add(cash,voucher)))invalid()
 const d={currency:regionCurrency(region)}
 return [['available_balance',available,d],...(cash===undefined?[]:[['cash_balance',cash,d] as const]),
  ...(voucher===undefined?[]:[['voucher_balance',voucher,d] as const])]
}

export function orgId(body:unknown){
 const id=report(body).id
 if(typeof id!=='string'||!moonshotOrgId.test(id))invalid()
 return id
}
export function accountBalance(body:unknown,currency:string):RawMetric[]{
 const r=report(body),d={currency}
 return [['admin_available_balance',money(integer(r.available_balance,true)),d],['cumulative_consumption',money(integer(r.total_consume,false,true)),d],
  ['cumulative_recharges',money(integer(r.total_recharge_amount,false,true)),d],['cumulative_vouchers',money(integer(r.total_voucher_amount,false,true)),d]]
}
export function rates(body:unknown):RawMetric[]{
 const r=report(body)
 return ['max_concurrency','max_requests_per_minute','max_token_per_minute','max_token_per_day'].map(id=>[id,integer(r[id])])
}
function namespaced(value:unknown){
 if(typeof value!=='string'||!value.trim()||value.length>256||/[\x00-\x1f\x7f]/.test(value))invalid()
 return value
}
async function opaque(kind:string,label:string){
 const bytes=new TextEncoder().encode('finopsdeck/moonshot/'+kind+'/v1\0'+label)
 const digest=await crypto.subtle.digest('SHA-256',bytes)
 return [...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('')
}
export async function projects(body:unknown,currency:string):Promise<RawMetric[]>{
 const r=report(body)
 if(Object.keys(r).length!==1||!Array.isArray(r.data)||r.data.length>1000)invalid()
 const seen=new Set<string>(),out:RawMetric[]=[]
 for(const it of r.data){
  const p=report(it),id=namespaced(p.id)
  if(seen.has(id))invalid()
  seen.add(id)
  const resourceId='project/'+await opaque('project',id)
  for(const cadence of projectCaps){
   const field=cadence+'_consume_limit'
   if(!Object.hasOwn(p,field))continue
   const n=p[field]===null?'0':integer(p[field],false,true),unlimited=n==='0'
   out.push(['project_'+cadence+'_spend_limit',money(n),{currency,resourceId,...(unlimited?{quotaLimitKind:'unlimited' as const}:{})}])
  }
 }
 return out
}

export type Period={periodStart:string;periodEnd:string;reportedDate:string}
function charges(body:Record<string,unknown>){
 const total=integer(body.total_fee),cash=integer(body.recharge_fee),voucher=integer(body.voucher_fee)
 sumMatches(cash,voucher,total)
 return {total,cash,voucher}
}
export function dailyBill(raw:unknown,w:Period,currency:string,account?:string):RawMetric[]{
 const b=report(raw)
 if(b.date!==w.reportedDate||!Array.isArray(b.model_details))invalid()
 const {total,cash,voucher}=charges(b)
 const totals={total:0n,cash:0n,voucher:0n},seen=new Set<string>()
 for(const entry of b.model_details){
  const d=report(entry),model=namespaced(d.model_id),key=namespaced(d.key)
  if(!['prompt','completion','auto-caching','cache-write-5m','cache-write-1h'].includes(String(d.token_type)))invalid()
  const id=JSON.stringify([model,d.token_type,key])
  if(seen.has(id))invalid()
  seen.add(id);integer(d.tokens)
  const values=charges(d)
  for(const axis of ['total','cash','voucher'] as const)totals[axis]+=BigInt(values[axis])
 }
 if(totals.total>BigInt(total)||totals.cash>BigInt(cash)||totals.voucher>BigInt(voucher))invalid()
 const details={...w,currency}
 return [['daily_billed_fee',money(total),{...details,...(account?{costEvidence:{billingAccountId:account}}:{})}],
  ['daily_recharge_deduction',money(cash),details],['daily_voucher_deduction',money(voucher),details]]
}

type Bucket={key:string;project:string;model:string;quantities:Map<string,string>}
export function bucket(raw:unknown,w:Period):Bucket{
 const r=report(raw)
 if(typeof r.bucket_time!=='string'||/\.\d{3}\d*[1-9]\d*(?:Z|[+-])/.test(r.bucket_time)||instant(r.bucket_time)!==w.periodStart)invalid()
 const key=namespaced(r.key),project=namespaced(r.project_id),model=namespaced(r.model_id),quantities=new Map<string,string>()
 for(const [field,key] of counters){
  if(!Object.hasOwn(r,field)&&field.startsWith('cache_write_'))continue
  quantities.set(key,integer(r[field]))
 }
 if(BigInt(quantities.get('cached_tokens')!)>BigInt(quantities.get('prompt_tokens')!))invalid()
 return {key,project,model,quantities}
}
export async function aggregate(rows:Bucket[],w:Period):Promise<RawMetric[]>{
 if(!rows.length)return []
 const groups=new Map<string,{prefix:string;resourceId:string;items:Bucket[]}>()
 const projects=new Map<string,string>(),models=new Map<string,string>()
 const current=(map:Map<string,string>,kind:string,id:string)=>map.get(id)??opaque(kind,id).then(hash=>{map.set(id,hash);return hash})
 const addGroup=(resourceId:string,prefix:string,row:Bucket)=>{
  let group=groups.get(resourceId)
  if(!group){group={prefix,resourceId,items:[]};groups.set(resourceId,group)}
  group.items.push(row)
 }
 for(const row of rows){
  const pid=await current(projects,'project',row.project),model=await current(models,'model',row.model)
  addGroup('account','daily_',row)
  addGroup('project/'+pid,'project_daily_',row)
  addGroup('project/'+pid+'/model/'+model,'project_model_daily_',row)
 }
 const points:RawMetric[]=[]
 for(const {prefix,resourceId,items} of groups.values()){
  for(const [,key] of counters){
   // Earlier records predate granular cache-write accounting. Missing values withhold just that counter per group.
   if(!items.every(item=>item.quantities.has(key)))continue
   const value=items.reduce((sum,item)=>add(sum,item.quantities.get(key)!),'0')
   points.push([prefix+key,value,{...w,resourceId}])
  }
 }
 return points
}

export function productBill(raw:unknown,w:Period,currency:string){
 const row=report(raw)
 if(Object.keys(row).some(field=>!['product','product_type','business_type','total_fee','recharge_fee','voucher_fee'].includes(field)))invalid()
 // The taxonomy is provider-defined. Bound and encode each component independently, including model paths.
 const labels=['product_type','business_type','product'].map(key=>{
  const label=row[key]
  if(typeof label!=='string'||!label||label!==label.trim()||new TextEncoder().encode(label).byteLength>192||/(?:^|[ /:])sk-(?:admin-|ms-)/i.test(label)||
    !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._:/+()-]*$/u.test(label))invalid()
  return label
 })
 const {total,cash,voucher}=charges(row),resourceId=dimensionId('product',...labels),details={...w,currency,resourceId}
 const points:RawMetric[]=[['daily_product_fee',money(total),details],['daily_product_recharge_deduction',money(cash),details],
  ['daily_product_voucher_deduction',money(voucher),details]]
 return {resourceId,points}
}
