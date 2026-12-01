import {previousUtcDay} from './time.ts'
import {ProviderError, type Manifest} from './types.ts'
import {decimal,object} from './validation.ts'

const root='/2010-04-01/Accounts/{accountSid}'
export const twilioRoutes={
  balance:root+'/Balance.json', account:root+'.json', inclusive:root+'/Usage/Records/Daily.json',
  group:'/v2/Public/Usage/BillingGroups/{billingGroupId}/Records'
}
const basicOrigin='https://api.twilio.com', billingOrigin='https://billing.twilio.com', oauthOrigin='https://oauth.twilio.com'
const pageSize=100, pages=3
const bad=()=>new ProviderError('invalid_response')
const legacyPaging=new Set(['first_page_uri','next_page_uri','previous_page_uri','page','page_size'])
const groupPaging=new Set(['pageSize','nextToken','previousToken'])
function completeObject(input:unknown,paging?:ReadonlySet<string>){
  const row=object(input)
  for(const [key,value] of Object.entries(row)){
    if(paging?.has(key))continue
    const name=key.toLowerCase().replaceAll('_','').replaceAll('-','')
    if(/^(?:error.*|message|code|moreinfo|partial.*|ispartial|incomplete|truncated|istruncated|contentrange|hasmore.*|hasnext.*|more|next.*|previous.*|.*page.*|cursor.*|continuation.*)$/.test(name) ||
      ((name==='success'||name==='ok'||name==='complete'||name==='iscomplete')&&value!==true) ||
      (name==='status' && !['active','suspended','closed'].includes(String(value))))throw bad()
  }
  return row
}
const validSid=(value:unknown):value is string=>typeof value==='string' && /^AC[0-9a-fA-F]{32}$/.test(value)
export function twilioAccountSid(value:unknown):string {
  if(!validSid(value))throw bad()
  return 'AC'+value.slice(2).toLowerCase()
}
const validToken=(value:unknown):value is string=>typeof value==='string' && /^[a-zA-Z0-9._~+/-]{1,2048}={0,2}$/.test(value)
export function validateTwilioCredentials(c:Record<string,string>) {
  const hasBasic=c.accountSid!==undefined || c.apiKey!==undefined
  const hasGroup=c.billingGroupId!==undefined || c.clientId!==undefined || c.clientSecret!==undefined
  if(hasBasic===hasGroup || (hasBasic && (!validSid(c.accountSid) || !c.apiKey)) ||
    (hasGroup && (!/^billing_group_[a-zA-Z0-9_-]{1,128}$/.test(c.billingGroupId??'') || !c.clientId || !c.clientSecret))) {
    throw new ProviderError('invalid_credentials')
  }
}

type FetchJson=(url:URL,init:RequestInit)=>Promise<unknown>
export function twilioReader(manifest:Manifest,path:string,c:Record<string,string>,asOf:string|undefined,fetchJson:FetchJson) {
  const group=path===twilioRoutes.group
  const origins=group?[oauthOrigin,billingOrigin]:[basicOrigin]
  if(!Object.values(twilioRoutes).includes(path) || group!==Boolean(c.billingGroupId) ||
    !origins.every(origin=>manifest.allowedOrigins.includes(origin)) || (path!==twilioRoutes.balance && !asOf)) {
    throw new ProviderError('invalid_manifest')
  }
  const day=asOf?previousUtcDay(asOf).periodStart.slice(0,10):''
  const basicPath=(template:string)=>template.replace('{accountSid}',c.accountSid!)
  const readBasic=(url:URL)=>fetchJson(url,{method:'GET',headers:{authorization:'Basic '+btoa(c.accountSid+':'+c.apiKey),accept:'application/json'}})

  async function legacyRows(include:boolean,onlyTotal:boolean) {
    const url=new URL(basicPath(twilioRoutes.inclusive),basicOrigin)
    const filters:Record<string,string>={StartDate:day,EndDate:day,IncludeSubaccounts:String(include),PageSize:String(pageSize)}
    if(onlyTotal) filters.Category='totalprice'
    url.search=new URLSearchParams(filters).toString()
    const rows:unknown[]=[]
    const tokens=new Set<string>()
    for(let index=0;index<(onlyTotal?1:pages);index++) {
      const page=completeObject(await readBasic(url),legacyPaging)
      if(!Array.isArray(page.usage_records) || page.usage_records.length>pageSize ||
        decimal(page.page,true)!==String(index) || decimal(page.page_size,true)!==String(pageSize)) throw bad()
      rows.push(...page.usage_records.map(row=>completeObject(row)))
      if(page.next_page_uri===null) return rows
      const uri=page.next_page_uri
      if(onlyTotal || typeof uri!=='string' || !uri.startsWith(url.pathname+'?') || uri.includes('#') || uri.includes('\\')) throw bad()
      const next=new URL(uri,basicOrigin)
      const allowed=new Set([...Object.keys(filters),'Page','PageToken'])
      for(const [k] of next.searchParams) {
        if(!allowed.has(k) || next.searchParams.getAll(k).length!==1) throw bad()
      }
      const token=next.searchParams.get('PageToken')
      if(Object.entries(filters).some(([k,v])=>next.searchParams.get(k)!==v) ||
        next.searchParams.get('Page')!==String(index+1) || !validToken(token) || tokens.has(token)) throw bad()
      tokens.add(token)
      url.searchParams.set('Page',String(index+1))
      url.searchParams.set('PageToken',token)
    }
    throw bad()
  }

  async function groupRows() {
    const auth=completeObject(await fetchJson(new URL('/v2/token',oauthOrigin),{method:'POST',
      headers:{accept:'application/json','content-type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({grant_type:'client_credentials',client_id:c.clientId!,client_secret:c.clientSecret!}).toString()}))
    if(typeof auth.token_type!=='string' || auth.token_type.toLowerCase()!=='bearer' || !validToken(auth.access_token) ||
      decimal(auth.expires_in,true)==='0') throw bad()
    const url=new URL(twilioRoutes.group.replace('{billingGroupId}',c.billingGroupId!),billingOrigin)
    const headers={authorization:'Bearer '+auth.access_token,accept:'application/json'}
    const records:unknown[]=[]
    const seen=new Set<string>()
    let updatedOn:unknown
    let snapshotDate:unknown
    for(let i=0;i<pages;i++) {
      const page=completeObject(await fetchJson(url,i?{method:'GET',headers}:{method:'POST',headers:{...headers,'content-type':'application/json'},
        body:JSON.stringify({startOn:day,endOn:day,aggregationPeriod:'DAILY',pageSize})}))
      const meta=completeObject(page.meta,groupPaging)
      if(!Array.isArray(page.records) || page.records.length>pageSize || meta.key!=='records' ||
        (decimal(meta.pageSize,true)!==String(pageSize) && decimal(meta.pageSize,true)!==String(page.records.length)) ||
        (i && (updatedOn!==page.updatedOn || snapshotDate!==page.asOf))) throw bad()
      updatedOn=page.updatedOn
      snapshotDate=page.asOf
      for(const raw of page.records){
        const row=completeObject(raw)
        completeObject(row.price)
        completeObject(row.usage)
        records.push(row)
      }
      if(meta.nextToken==null)return {records,updatedOn,asOf:snapshotDate}
      if(!validToken(meta.nextToken) || seen.has(meta.nextToken))throw bad()
      seen.add(meta.nextToken)
      url.search=new URLSearchParams({pageToken:meta.nextToken,pageSize:String(pageSize)}).toString()
    }
    throw bad()
  }
  let used=false
  return {async get(cursor?:number|string) {
    if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
    if(used)throw new ProviderError('upstream_error')
    used=true
    if(group) return groupRows()
    if(path===twilioRoutes.balance) {
      const balance=completeObject(await readBasic(new URL(basicPath(path),basicOrigin)))
      if(twilioAccountSid(balance.account_sid)!==twilioAccountSid(c.accountSid))throw bad()
      return {account_sid:balance.account_sid,balance:balance.balance,currency:balance.currency}
    }
    if(path===twilioRoutes.inclusive)return {records:await legacyRows(true,false)}
    const {sid,owner_account_sid}=completeObject(await readBasic(new URL(basicPath(twilioRoutes.account),basicOrigin)))
    const accountId=twilioAccountSid(sid),parentId=twilioAccountSid(owner_account_sid)
    if(accountId!==twilioAccountSid(c.accountSid))throw bad()
    return {owner:parentId,records:await legacyRows(parentId===accountId,true)}
  }}
}
