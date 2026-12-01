import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

const invalid=():never=>{throw new ProviderError('invalid_response')}
function keys(row:Record<string,unknown>,allowed:readonly string[]){
 if(Object.keys(row).some(k=>!allowed.includes(k)))invalid()
 return row
}
function reply(raw:unknown,operation:string,fields:string[]){
 const payload=keys(object(raw),['request','reply']),request=keys(object(payload.request),['ip','operation'])
 if(request.operation!==operation)invalid()
 const result=keys(object(payload.reply),['code','detail',...fields])
 if(!(result.code instanceof JsonNumber)||result.code.source!=='300'||result.detail!=='success')invalid()
 return result
}
function list(raw:unknown):unknown[]{
 if(!Array.isArray(raw))return invalid()
 return raw
}
function integer(raw:unknown){
 if(typeof raw!=='string'||!/^([1-9]\d{0,17}|0)$/.test(raw))return invalid()
 return raw
}
function textAmount(raw:unknown){
 if(typeof raw!=='string'||!/^-?(0|[1-9]\d*)(\.\d+)?$/.test(raw))return invalid()
 return decimal(raw)
}
function localTime(raw:unknown){
 if(typeof raw!=='string'||!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw))return invalid()
 instant(raw.replace(' ','T')+'Z')
 return raw
}
export function nameSiloBalance(raw:unknown):RawMetric[]{
 const v=reply(raw,'getAccountBalance',['balance']).balance
 if(!(v instanceof JsonNumber))return invalid()
 return [['account_balance',decimal(v),{currency:'USD'}]]
}
export function nameSiloDomains(raw:unknown):RawMetric[]{
 const r=reply(raw,'listDomains',['domains','pager']),pager=keys(object(r.pager),['total','page','pageSize'])
 if(!(pager.page instanceof JsonNumber)||pager.page.source!=='1'||pager.pageSize!=='100')invalid()
 const total=integer(pager.total),rows=list(r.domains)
 const names=new Set<string>()
 for(const value of rows){
  const name=keys(object(value),['domain','created','expires','maxBid']).domain
  if(typeof name!=='string'||!name.trim()||names.has(name.toLowerCase()))return invalid()
  names.add(name.toLowerCase())
 }
 if(rows.length>100||BigInt(rows.length)>BigInt(total)||(!rows.length)!==(total==='0'))invalid()
 return [['active_domains',total]]
}
export function nameSiloPortfolios(raw:unknown):RawMetric[]{
 const portfolios=list(reply(raw,'portfolioList',['portfolios']).portfolios)
 if(portfolios.some(v=>typeof v!=='string'||!v.trim())||new Set(portfolios).size!==portfolios.length)invalid()
 return [['active_portfolios',String(portfolios.length)]]
}
export function nameSiloExpirations(raw:unknown):RawMetric[]{
 const count=reply(raw,'countExpiringDomains',['body']).body
 if(!(count instanceof JsonNumber))return invalid()
 return [['expiring_domains_100_days',integer(count.source)]]
}
export interface NameSiloOrder{id:string;date:string;total:string}
function header(row:Record<string,unknown>):NameSiloOrder{
 if(typeof row.order_number!=='string'||!/^[1-9]\d{0,29}$/.test(row.order_number))return invalid()
 return {id:row.order_number,date:localTime(row.order_date),total:textAmount(row.total)}
}
const headerKeys=['order_number','order_date','method','total']
export function nameSiloOrders(raw:unknown,day:string):NameSiloOrder[]{
 const entries=list(reply(raw,'listOrders',['order']).order),seen=new Set<string>(),orders:NameSiloOrder[]=[]
 const midnight=Date.parse(instant(day+'T00:00:00Z',true))
 const wall=(time:number)=>new Date(time).toISOString().slice(0,19).replace('T',' ')
 const first=wall(midnight-1000),last=wall(midnight+86400000)
 for(const entry of entries){
  const row=header(keys(object(entry),headerKeys))
  if(seen.has(row.id)||row.date<first||row.date>last)invalid()
  seen.add(row.id)
  if(row.date.startsWith(day+' '))orders.push(row)
 }
 return orders.sort((a,b)=>a.id.length-b.id.length||(a.id<b.id?-1:1))
}
export function nameSiloOrderTotals(orders:NameSiloOrder[],day:string,code?:string):RawMetric[]{
 const points:RawMetric[]=[['daily_order_count',String(orders.length),{reportedDate:day}]]
 if(code){
  const gross=orders.reduce((total,o)=>decimal(combineDecimals(total,o.total,'add')),'0')
  points.push(['daily_gross_order_amount',gross,{currency:code,reportedDate:day}])
 }
 return points
}
export function nameSiloCredits(raw:unknown,order:NameSiloOrder,code:string|undefined,at:string):RawMetric[]{
 const r=reply(raw,'orderDetails',[...headerKeys,'order_details']),echo=header(r)
 if(echo.id!==order.id||echo.date!==order.date||echo.total!==order.total)invalid()
 const latest=new Date(Date.parse(instant(at,true))+14*3600000).toISOString().slice(0,19).replace('T',' ')
 const credits=new Map<string,{count:number;total:string}>()
 for(const rawLine of list(r.order_details)){
  const line=keys(object(rawLine),['description','years_qty','price','subtotal','status','credited_amount','credited_date'])
  if(line.status==='Processed'&&line.credited_amount===undefined&&line.credited_date===undefined)continue
  if(line.status!=='Credited')invalid()
  const date=localTime(line.credited_date),amount=textAmount(line.credited_amount)
  if(date<order.date||date>latest||amount.startsWith('-'))invalid()
  const day=date.slice(0,10),n=credits.get(day)??{count:0,total:'0'}
  credits.set(day,{count:n.count+1,total:decimal(combineDecimals(n.total,amount,'add'))})
 }
 const points:RawMetric[]=[]
 for(const day of [...credits.keys()].sort()){
  const credit=credits.get(day)!,scope={resourceId:'order/'+order.id,reportedDate:day}
  points.push(['order_reported_credit_line_count',String(credit.count),scope])
  if(code)points.push(['order_reported_credit_amount',credit.total,{...scope,currency:code}])
 }
 return points
}
