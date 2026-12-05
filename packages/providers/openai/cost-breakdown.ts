import {combineDecimals, createProviderHttp, currency, decimal, JsonNumber, object, ProviderError, validateCredentials,
  type Manifest, type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'

const groupings = ['project_id','line_item','api_source','completion_window'] as const
export type OpenAiCostGrouping = typeof groupings[number]
export type OpenAiCostRange = {from:string; to:string}
export type OpenAiCostGroup = {
  name:string|null
  amount:string
  quantity:string|null
  quantityUnit:string|null
  model?:string
  tokenType?:string
}
export type OpenAiCostDay = {
  currency:string
  total:string|null
  groupedTotal:string|null
  difference:string|null
  status:'matched'|'different'|'missing-total'|'missing-breakdown'
  groups:OpenAiCostGroup[]
}
export type OpenAiCostBreakdown = OpenAiCostRange & {
  grouping:OpenAiCostGrouping
  readAt:string
  days:{day:string; currencies:OpenAiCostDay[]}[]
  breakdownError:{code:ProviderErrorCode; retryAt:number|null}|null
}
export const openAiCostBreakdownMaxDays = 31
const secondsPerDay = 86_400
const maxPages = 3
const maxRows = 512
const maxCurrencies = 16
const quantityUnits = new Set(['tokens','1000_tokens','duration_seconds','duration_minutes','duration_hours','gibibyte_hours','images','characters'])
const costDimensions = ['project_id','line_item','user_id','api_source','api_key_id','completion_window']
const costFields = new Set(['object','amount','organization_id',...costDimensions,
  'quantity','quantity_unit','model','token_type'])

export function isOpenAiCostGrouping(value:unknown):value is OpenAiCostGrouping {
  return groupings.some(grouping=>grouping===value)
}

function validDay(value:unknown):value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value
}

export function openAiCostBreakdownRange(from:unknown,to:unknown,now:Date):OpenAiCostRange|null {
  if (!validDay(from) || !validDay(to) || !Number.isFinite(now.getTime()) || from > to ||
      Date.parse(to) + secondsPerDay*1000 > now.getTime() ||
      Date.parse(to) - Date.parse(from) >= openAiCostBreakdownMaxDays*secondsPerDay*1000) return null
  return {from,to}
}

type CurrencyRows = Map<string,{groups:Map<string|null,OpenAiCostGroup>; incomplete:boolean}>
type Report = Map<number,CurrencyRows>
type OrganizationScope = {id?:string}
const invalid = () => new ProviderError('invalid_response')
export function checkedOpenAiCostOrganizationId(value:unknown,expected?:string):string|undefined {
  if (value == null) return expected
  if (typeof value !== 'string' || !value.length || value.length>512 || /[^\x21-\x7e]/.test(value) ||
      (expected !== undefined && expected !== value)) throw invalid()
  return value
}

function numeric(value:unknown) {
  if (!(value instanceof JsonNumber)) throw invalid()
  return decimal(value)
}

function validCostLabel(value:unknown):value is string {
  return typeof value==='string' && value.length<=512 && value.trim().length>0 && !/[\x00-\x1f\x7f]/.test(value)
}

// Each name represents one aggregate in the requested dimension. A second row with the
// same name and currency is ambiguous, including two organization totals or two null names.
function addRow(currencies:CurrencyRows,raw:unknown,grouping:OpenAiCostGrouping|null,organization:OrganizationScope) {
  const row = object(raw)
  if (row.object !== 'organization.costs.result' || costDimensions.some(key=>key!==grouping && row[key]!=null) ||
      Object.keys(row).some(key=>!costFields.has(key) && row[key]!=null)) throw invalid()
  const id = checkedOpenAiCostOrganizationId(row.organization_id,organization.id)
  if (id !== undefined) organization.id = id
  const amount = object(row.amount)
  if (typeof amount.currency !== 'string' || !/^[a-z]{3}$/i.test(amount.currency)) throw invalid()
  const code = currency(amount.currency)
  const value = numeric(amount.value)
  // An unavailable window makes this currency's breakdown incomplete for the bucket.
  const missingWindow = grouping === 'completion_window' && row.completion_window == null
  const name = grouping === null || missingWindow ? null : row[grouping]
  if (name !== null && !validCostLabel(name)) throw invalid()
  if (grouping === 'api_source' && name !== 'agents_api' && name !== 'unlabeled') throw invalid()
  if (grouping === 'completion_window' && name !== null && name !== '2h' && name !== '8h' && name !== 'unlabeled') throw invalid()
  const model = row.model, tokenType = row.token_type
  if ((model!=null || tokenType!=null) && (grouping!=='line_item' || name===null)) throw invalid()
  if ((model!=null && !validCostLabel(model)) || (tokenType!=null && !validCostLabel(tokenType))) throw invalid()
  let currencyRows = currencies.get(code)
  if (!currencyRows) {
    if (currencies.size >= maxCurrencies) throw new ProviderError('response_too_large')
    currencyRows = {groups:new Map(),incomplete:false}
    currencies.set(code,currencyRows)
  }
  if (missingWindow) {
    currencyRows.incomplete = true
    return
  }
  const {groups} = currencyRows
  if (groups.has(name)) throw invalid()
  const unit = row.quantity_unit
  const quantityUnit = grouping === 'line_item' && row.quantity != null && typeof unit === 'string' && quantityUnits.has(unit) ? unit : null
  groups.set(name,{name,amount:value,quantityUnit,quantity:quantityUnit ? numeric(row.quantity) : null,
    ...(model!=null ? {model} : {}),...(tokenType!=null ? {tokenType} : {})})
}

async function readReport(read:(query:URLSearchParams)=>Promise<unknown>,start:number,end:number,
  grouping:OpenAiCostGrouping|null,organization:OrganizationScope) {
  const days = (end-start)/secondsPerDay
  const query = new URLSearchParams({start_time:String(start),end_time:String(end),bucket_width:'1d',limit:String(days)})
  if (grouping) query.set('group_by',grouping)
  const report:Report = new Map()
  const cursors = new Set<string>()
  let rows = 0
  for (let pageNumber=1;pageNumber<=maxPages;pageNumber++) {
    const page = object(await read(query))
    if (page.object!=='page' || typeof page.has_more!=='boolean' || !Array.isArray(page.data) || page.data.length>days) throw invalid()
    for (const raw of page.data) {
      const bucket = object(raw)
      const time = Number(numeric(bucket.start_time))
      if (bucket.object!=='bucket' || !Number.isSafeInteger(time) || time<start || time>=end || time%secondsPerDay!==0 ||
          numeric(bucket.start_time)!==String(time) || numeric(bucket.end_time)!==String(time+secondsPerDay) ||
          !Array.isArray(bucket.results) || report.has(time)) throw invalid()
      rows += bucket.results.length
      if (rows>maxRows) throw new ProviderError('response_too_large')
      const currencies:CurrencyRows = new Map()
      for (const row of bucket.results) addRow(currencies,row,grouping,organization)
      report.set(time,currencies)
    }
    if (!page.has_more) {
      if (page.next_page!==null) throw invalid()
      return report
    }
    const cursor = page.next_page
    if (typeof cursor!=='string' || !cursor.length || cursor.length>2048 || /[\x00-\x1f\x7f]/.test(cursor) ||
        !page.data.length || cursors.has(cursor)) throw invalid()
    cursors.add(cursor)
    query.set('page',cursor)
  }
  throw new ProviderError('response_too_large')
}

// combineDecimals retains the operands' scale. Canonicalize the result without
// feeding a potentially expanded exponent back through the input-token length limit.
function monetary(left:string,right:string,operation:'add'|'subtract') {
  const value = combineDecimals(left,right,operation)
  return value.includes('.') ? value.replace(/0+$/,'').replace(/\.$/,'') : value
}

function reconcile(code:string,totalRows:CurrencyRows|undefined,groupRows:CurrencyRows|undefined):OpenAiCostDay {
  const total = totalRows?.get(code)?.groups.get(null)?.amount ?? null
  const groupCurrency = groupRows?.get(code)
  const groups = groupCurrency && !groupCurrency.incomplete ? [...groupCurrency.groups.values()] : []
  const groupedTotal = groups.length ? groups.reduce((sum,g)=>monetary(sum,g.amount,'add'),'0') : null
  const difference = total!==null && groupedTotal!==null ? monetary(total,groupedTotal,'subtract') : null
  const status = total===null ? 'missing-total' : groupedTotal===null ? 'missing-breakdown' : difference==='0' ? 'matched' : 'different'
  return {currency:code,total,groupedTotal,difference,status,groups}
}

export async function readOpenAiCostBreakdown(manifest:Manifest,credentials:Record<string,string>,range:OpenAiCostRange,
  grouping:OpenAiCostGrouping,options:{fetcher?:typeof fetch;now?:Date;signal?:AbortSignal}={}):Promise<OpenAiCostBreakdown> {
  const now = options.now ?? new Date()
  if (manifest.id!=='openai' || manifest.allowedOrigins.length!==1 || manifest.allowedOrigins[0]!=='https://api.openai.com' ||
      !isOpenAiCostGrouping(grouping)) throw new ProviderError('invalid_manifest')
  if (!openAiCostBreakdownRange(range.from,range.to,now)) throw new ProviderError('invalid_timestamp')
  validateCredentials(manifest,credentials)
  const fetcher = options.fetcher ?? fetch
  const checkedFetch:typeof fetch = async (input,init)=>{
    const signal = options.signal
    if (signal?.aborted) throw new ProviderError('timeout')
    let response:Response
    try {
      response = await fetcher(input,signal ? {...init,signal:init?.signal ? AbortSignal.any([init.signal,signal]) : signal} : init)
    } catch (error) {
      if (signal?.aborted) throw new ProviderError('timeout')
      throw error
    }
    if (response.ok && (response.status!==200 || response.headers.has('content-range'))) {
      void response.body?.cancel().catch(()=>{})
      throw invalid()
    }
    return response
  }
  const read = (params:URLSearchParams)=>createProviderHttp(manifest,{auth:'bearer',path:'/v1/organization/costs?'+params},credentials,checkedFetch).get()
  const start = Date.parse(range.from)/1000
  const end = Date.parse(range.to)/1000 + secondsPerDay
  const organization:OrganizationScope = {}
  const totals = await readReport(read,start,end,null,organization)
  let breakdown:Report = new Map()
  let breakdownError:OpenAiCostBreakdown['breakdownError'] = null
  try {
    const candidate = await readReport(read,start,end,grouping,organization)
    for (const [time,currencies] of candidate) {
      if (new Set([...(totals.get(time)?.keys() ?? []),...currencies.keys()]).size > maxCurrencies)
        throw new ProviderError('response_too_large')
    }
    breakdown = candidate
  } catch (cause) {
    const error = cause instanceof ProviderError ? cause : new ProviderError('upstream_error')
    breakdownError = {code:error.code,retryAt:error.retryAt ?? null}
  }
  const days:OpenAiCostBreakdown['days'] = []
  for (let time=start;time<end;time+=secondsPerDay) {
    const totalRows = totals.get(time), groupRows = breakdown.get(time)
    const codes = new Set([...(totalRows?.keys() ?? []),...(groupRows?.keys() ?? [])])
    days.push({day:new Date(time*1000).toISOString().slice(0,10),
      currencies:[...codes].sort().map(code=>reconcile(code,totalRows,groupRows))})
  }
  return {from:range.from,to:range.to,grouping,readAt:now.toISOString(),days,breakdownError}
}
