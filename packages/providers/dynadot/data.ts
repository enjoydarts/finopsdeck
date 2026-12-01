import {currency,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function fields(input:unknown,allowed:readonly string[]){
 const row=object(input)
 if(Object.keys(row).some(k=>!allowed.includes(k)))invalid()
 return row
}
function envelope(input:unknown,key:string,keys:readonly string[]){
 const root=fields(input,[key]),row=fields(root[key],['ResponseCode','Status','Error',...keys])
 if(decimal(row.ResponseCode)!=='0'||row.Status!=='success'||row.Error!==undefined)invalid()
 return row
}
export function balances(value:unknown):RawMetric[]{
 const row=envelope(value,'GetAccountBalanceResponse',['BalanceList'])
 if(!Array.isArray(row.BalanceList))invalid()
 const seen=new Set<string>()
 return row.BalanceList.map(input=>{
  const item=fields(input,['Currency','Amount']),code=currency(item.Currency)
  if(seen.has(code))invalid()
  seen.add(code);return ['account_balance',decimal(item.Amount),{currency:code}]
 })
}
export function tier(value:unknown):RawMetric[]{
 const row=envelope(value,'TldPriceResponse',['PriceLevel','Currency','TldPrice'])
 currency(row.Currency)
 if(!Array.isArray(row.TldPrice)||row.TldPrice.length>1||typeof row.PriceLevel!=='string')invalid()
 const levels=new Map([['Regular Pricing',['regular','60','1']],['Bulk Pricing',['bulk','600','5']],['Super Bulk Pricing',['super-bulk','6000','35']]])
 const level=levels.get(row.PriceLevel);if(!level)invalid()
 const details={resourceId:'pricing/'+level[0],coverage:'account' as const}
 return [['price_level','1',details],['tier_api_requests_per_minute',level[1],details],['tier_api_threads',level[2],details]]
}
function domainName(value:unknown){
 if(typeof value!=='string'||!value||value.length>253||/[\s/@\\?#:%]/.test(value))invalid()
 let name:string
 try{name=new URL('https://'+value).hostname}catch{invalid()}
 if(!name.includes('.')||name.split('.').some(s=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)))invalid()
 return name
}
function epoch(value:unknown){
 const token=value instanceof JsonNumber?value.source:value
 if(typeof token!=='string'||!/^\d{13}$/.test(token))invalid()
 return Number(token)
}
const domainFields=['Name','Expiration','Registration','NameServerSettings','Whois','Locked','Disabled','UdrpLocked','RegistrantUnverified','Hold','Privacy','isForSale','RenewOption','Note','Folder','Status']
export interface DomainRow{name:string;status:string;expires?:number;flags:RawMetric[]}
export function domainPage(payload:unknown):DomainRow[]{
 const row=envelope(payload,'ListDomainInfoResponse',['MainDomains'])
 if(!Array.isArray(row.MainDomains)||row.MainDomains.length>50)invalid()
 const names=new Set<string>()
 return row.MainDomains.map(value=>{
  const item=fields(value,domainFields),name=domainName(item.Name)
  if(names.has(name)||(item.Status!=='active'&&item.Status!=='moved'))invalid()
  names.add(name)
  const flags:RawMetric[]=[]
  for(const [field,key] of [['Locked','domain_locked'],['Hold','domain_on_hold'],['Disabled','domain_disabled']] as const){
   if(item[field]===undefined)continue
   if(item[field]!=='yes'&&item[field]!=='no')invalid()
   flags.push([key,item[field]==='yes'?'1':'0'])
  }
  return {name,status:item.Status,...(item.Expiration===undefined?{}:{expires:epoch(item.Expiration)}),flags}
 })
}
export async function domainMetrics(rows:DomainRow[],at:string){
 const active=rows.filter(r=>r.status==='active'),moved=rows.filter(r=>r.status==='moved')
 const points:RawMetric[]=[['listed_domains',String(rows.length)],['active_domains',String(active.length)],['moved_domains',String(moved.length)]]
 const resources:{id:string;name:string}[]=[]
 for(const row of active){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('dynadot-domain-v1\0'+row.name))
  const digest=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join(''),id='domain/'+digest
  resources.push({id,name:digest.slice(0,12)})
  const details={resourceId:id};points.push(['domain_active','1',details],...row.flags.map(([key,v]):RawMetric=>[key,v,details]))
  if(row.expires!==undefined)points.push(['domain_days_to_expiry',String(Math.max(0,Math.floor((row.expires-Date.parse(at))/86_400_000))),details])
 }
 return {points,resources}
}
function amount(value:unknown,code:string){
 if(value instanceof JsonNumber)return decimal(value)
 if(typeof value!=='string')invalid()
 const signs:Record<string,string>={USD:'$',EUR:'€',GBP:'£',CAD:'C$',AUD:'A$',BRL:'R$',INR:'₹'}
 let token=value.trim(),sign=''
 if(token.startsWith('-')){sign='-';token=token.slice(1)}
 if(token.startsWith(code+' '))token=token.slice(4)
 else if(signs[code]&&token.startsWith(signs[code]!))token=token.slice(signs[code]!.length)
 if(!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(token))invalid()
 return decimal(sign+token)
}
const states=['Shopping','Submitted','Waitpay','Processing','Completed','Problem','Deleted','Cancelled'] as const
export function orderMetrics(payload:unknown,day:string){
 const root=envelope(payload,'OrderListResponse',['OrderList'])
 if(!Array.isArray(root.OrderList))invalid()
 const seen=new Set<string>(),points:RawMetric[]=[],amounts:RawMetric[]=[]
 const target=Date.parse(day+'T00:00:00Z')
 let ambiguous=false
 for(const value of root.OrderList){
  const row=fields(value,['OrderId','SubmittedDate','Currency','PaymentMethod','TotalCost','TotalPaid','Status','ItemList'])
  const id=row.OrderId instanceof JsonNumber?decimal(row.OrderId,true):row.OrderId
  if(typeof id!=='string'||!(/^[1-9]\d{0,31}$/.test(id))||seen.has(id)||typeof row.SubmittedDate!=='string'||!/^\d{4}\/\d\d\/\d\d$/.test(row.SubmittedDate))invalid()
  seen.add(id)
  const reportedDate=row.SubmittedDate.replaceAll('/','-'),submitted=Date.parse(instant(reportedDate+'T00:00:00Z'))
  if(Math.abs(submitted-target)>86_400_000)invalid()
  if(reportedDate!==day)continue
  if(!states.some(s=>s===row.Status))invalid()
  const resourceId='order/'+id,details={reportedDate,resourceId}
  for(const state of states)points.push(['order_status',row.Status===state?'1':'0',{reportedDate,resourceId:resourceId+'/status/'+state.toLowerCase()}])
  if(row.ItemList!==undefined){if(!Array.isArray(row.ItemList))invalid();points.push(['order_item_count',String(row.ItemList.length),details])}
  for(const [field,key] of [['TotalCost','order_reported_total'],['TotalPaid','order_reported_paid']] as const){
   if(row[field]===undefined)continue
   try{const code=currency(row.Currency);amounts.push([key,amount(row[field],code),{...details,currency:code}])}catch{ambiguous=true}
  }
 }
 return {points,amounts,ambiguous}
}
