import {decimal,instant,JsonNumber,object,previousUtcDay,previousUtcMonth,ProviderError} from '../../plugin-sdk/src/index.ts'
import {mistralGroupBy,mistralMaxPages,mistralPageSize} from '../../plugin-sdk/src/mistral-usage.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {dimensionId,headroom,nonnegative} from '../src/usage-quantities.ts'

function invalid():never { throw new ProviderError('invalid_response') }
function amount(value:unknown,integer=false) {
  if (!(value instanceof JsonNumber)) return invalid()
  return integer ? decimal(value,true) : nonnegative(value)
}
function currency(value:unknown) {
  return value === 'USD' || value === 'EUR' ? value : invalid()
}
function member(value:unknown,options:readonly string[]):string {
  return typeof value === 'string' && options.includes(value) ? value : invalid()
}
function label(value:unknown) {
  // Only provider billing dimensions are eligible. User, workspace and key fields never enter resource names.
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/ -]{0,95}$/.test(value) ||
      /(?:^|[ /])(?:sk-|Bearer |api[_ -]?key[=: ])/i.test(value)) return invalid()
  return value
}
function unique(seen:Set<string>,key:string) {
  if (seen.has(key)) invalid()
  seen.add(key)
}
function midnight(raw:unknown,expected:string) {
  // instant() truncates sub-millisecond precision. A non-zero fraction is outside the requested UTC boundary.
  if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT00:00:00(?:\.0{1,9})?(?:Z|\+00:00)$/.test(raw) ||
      instant(raw) !== expected) invalid()
}

export const mistralOverage:Adapter = {
  path:'/v1/admin/spend-limit',auth:'x-api-key',source:'mistral-overage',allowEmpty:true,
  refreshMetrics:['current_spend_against_limit','monthly_spend_limit','spend_limit_remaining','api_spend_against_limit','vibe_spend_against_limit'],
  decode(row) {
    const limits=object(row.limits), completion=object(limits.completion)
    const details={currency:currency(limits.currency)}
    if (typeof completion.monthly_limit_reached !== 'boolean' ||
        (completion.no_monthly_limit !== undefined && typeof completion.no_monthly_limit !== 'boolean')) invalid()
    const result:RawMetric[]=[]
    if (completion.total_usage != null) result.push(['current_spend_against_limit',amount(completion.total_usage),details])
    if (completion.no_monthly_limit !== true && completion.usage_limit != null) {
      const limit=amount(completion.usage_limit)
      result.push(['monthly_spend_limit',limit,details])
      if (completion.total_usage != null) result.push(['spend_limit_remaining',headroom(limit,amount(completion.total_usage)),details])
    }
    if (completion.usage != null) result.push(['api_spend_against_limit',amount(completion.usage),details])
    if (completion.vibe_usage != null) result.push(['vibe_spend_against_limit',amount(completion.vibe_usage),details])
    return result
  }
}
const mistralRates:Adapter={
  path:'/v1/admin/rate-limit',auth:'x-api-key',source:'mistral-rates',
  refreshMetrics:['requests_per_second_limit','tokens_per_minute_limit','tokens_per_month_limit'],
  decode(row) {
    const result:RawMetric[]=[['requests_per_second_limit',amount(row.requests_per_second,true)]]
    // The generated response example has unkeyed rows despite declaring a model-keyed map.
    if (Array.isArray(row.tokens_limits_by_model)) {
      for (const raw of row.tokens_limits_by_model) {
        const rates=object(raw)
        amount(rates.tokens_per_minute,true)
        amount(rates.tokens_per_month,true)
      }
      return result
    }
    for (const [model,raw] of Object.entries(object(row.tokens_limits_by_model))) {
      const rates=object(raw),details={resourceId:dimensionId('model',label(model)),coverage:'resource' as const}
      result.push(['tokens_per_minute_limit',amount(rates.tokens_per_minute,true),details],
        ['tokens_per_month_limit',amount(rates.tokens_per_month,true),details])
    }
    return result
  }
}

const queryKeys=new Set(['start','end','time_bucket','group_by','include_nb_api_calls','limit','offset','customer_id'])
const groupKeys=new Set(['time_bucket','value','nb_api_calls','count','customer_id'])
function empty(value:unknown) { return value == null || Array.isArray(value) && value.length === 0 }
function usagePage(row:Record<string,unknown>,ctx:ReadContext,detail:boolean,offset:number) {
  const meta=object(row.metadata),params=object(meta.query_params),period=previousUtcDay(ctx.asOf)
  midnight(params.start,period.periodStart)
  midnight(params.end,period.periodEnd)
  const size=detail ? mistralPageSize : 1
  if (typeof meta.has_more !== 'boolean' || params.time_bucket !== 'day' || params.include_nb_api_calls !== true ||
      amount(params.limit,true) !== String(size) || amount(params.offset,true) !== String(offset) ||
      !Array.isArray(row.groups) || row.groups.length > size || (meta.has_more && (!detail || row.groups.length !== size))) invalid()
  const grouping=params.group_by
  if (detail ? !Array.isArray(grouping) || grouping.length !== mistralGroupBy.length || !mistralGroupBy.every(d=>grouping.includes(d)) : !empty(grouping)) invalid()
  for (const [key,value] of Object.entries(params)) if (!queryKeys.has(key) && !empty(value)) invalid()
  const customer=params.customer_id ?? null
  if (customer !== null && (typeof customer !== 'string' || !customer || customer.length > 128)) invalid()
  const groups=row.groups.map(raw=>{
    const group=object(raw)
    midnight(group.time_bucket,period.periodStart)
    if (group.customer_id != null && group.customer_id !== customer) invalid()
    for (const [key,value] of Object.entries(group)) {
      if (value != null && !groupKeys.has(key) && !(detail && mistralGroupBy.some(d=>d===key))) invalid()
    }
    for (const key of ['count','value','nb_api_calls']) if (group[key] != null) amount(group[key],true)
    return group
  })
  return {groups,period,customer}
}

const mistralTotal:Adapter={
  path:'/v1/admin/usage/query',mistralUsage:'total',auth:'x-api-key',source:'mistral-usage-total',history:'day',
  refreshMetrics:['daily_api_requests','daily_usage_records'],
  decode(row,ctx) {
    const {period,groups}=usagePage(row,ctx,false,0),sums=object(row.aggregates)
    const calls=amount(sums.total_api_calls,true),records=amount(sums.total_count,true),customers=amount(sums.customer_count,true)
    const value=amount(sums.total_value),types=amount(sums.usage_type_count,true)
    if (!['0','1'].includes(customers) || (records !== '0' && (!groups.length || customers === '0')) ||
        (records === '0' && [calls,value,types,customers].some(v=>v !== '0')) ||
        (!groups.length && calls !== '0') || (groups[0]?.nb_api_calls != null && amount(groups[0].nb_api_calls,true) !== calls) ||
        (groups[0]?.count != null && amount(groups[0].count,true) !== records)) invalid()
    return [['daily_api_requests',calls,period],['daily_usage_records',records,period]]
  }
}
const mistralDetail:Adapter={
  path:'/v1/admin/usage/query',auth:'x-api-key',mistralUsage:'detail',source:'mistral-usage-detail',history:'day',allowEmpty:true,
  refreshMetrics:['daily_billing_quantity','daily_billing_requests'],
  pagination:{maxRequests:mistralMaxPages,async read(http) {
    const pages=[]
    for(let i=0;i<mistralMaxPages;i++) {
      const row=object(await http.get(i*mistralPageSize))
      pages.push(row)
      const more=object(row.metadata).has_more
      if(more===false) return {pages}
      if(more!==true || !Array.isArray(row.groups) || row.groups.length!==mistralPageSize) invalid()
    }
    return invalid()
  }},
  decode(row,ctx) {
    if(!Array.isArray(row.pages)) return invalid()
    const seen=new Set<string>(),result:RawMetric[]=[]
    let priorCustomer:unknown
    for (const [i,raw] of row.pages.entries()) {
      const {groups,period,customer}=usagePage(object(raw),ctx,true,i*mistralPageSize)
      if (i && (customer!==priorCustomer || !groups.length)) invalid()
      priorCustomer=customer
      for(const group of groups) {
        const resourceId=dimensionId('usage',...mistralGroupBy.map(key=>group[key]==null ? '-' : '+'+label(group[key])))
        unique(seen,resourceId)
        const details={...period,resourceId,coverage:'resource' as const}
        if(group.value!=null) result.push(['daily_billing_quantity',amount(group.value,true),details])
        if(group.nb_api_calls!=null) result.push(['daily_billing_requests',amount(group.nb_api_calls,true),details])
      }
    }
    return result
  }
}
const mistralSpending:Adapter={
  path:'/v1/admin/spending-limits',auth:'x-api-key',source:'mistral-spending-limits',allowEmpty:true,
  refreshMetrics:['spending_limit_amount','spending_limit_used'],
  pagination:{maxRequests:mistralMaxPages,async read(http) {
    const limits:unknown[]=[]
    let expected:number|undefined
    for(let page=1;page<=mistralMaxPages;page++) {
      const row=object(await http.get(page)),total=Number(amount(row.total,true))
      if(total>mistralMaxPages*mistralPageSize || (expected!==undefined && total!==expected) ||
          amount(row.page,true)!==String(page) || amount(row.page_size,true)!==String(mistralPageSize) ||
          !Array.isArray(row.limits) || row.limits.length!==Math.min(total-limits.length,mistralPageSize)) invalid()
      expected=total
      limits.push(...row.limits)
      if(limits.length===total) return {limits}
    }
    return invalid()
  }},
  decode(row,ctx) {
    if(!Array.isArray(row.limits)) return invalid()
    const result:RawMetric[]=[],seen=new Set<string>()
    for(const raw of row.limits) {
      const rule=object(raw)
      const scope=member(rule.scope,['org','workspace','user_group','user','api_key'])
      const product=member(rule.product,['all','api','vibe_code'])
      if(typeof rule.id!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(rule.id)) invalid()
      unique(seen,rule.id.toLowerCase())
      const period=member(rule.period,['hour','day','week','month','year','none'])
      const anchor=member(rule.anchor,['calendar','start','first_use'])
      if(amount(rule.period_count,true)==='0' && period!=='none') invalid()
      const resetAt=rule.resets_at===null ? undefined : instant(rule.resets_at)
      if(resetAt && (resetAt<=ctx.asOf || period==='none')) invalid()
      const individuallyCounted=scope==='user_group' && rule.group_kind==='per_member' ||
        (scope==='user' || scope==='api_key') && rule.subject_id===null
      if(rule.used!==null && (rule.amount===null || individuallyCounted)) invalid()
      if(rule.amount!==null && !resetAt && period!=='none' && anchor!=='first_use') invalid()
      const details={currency:currency(rule.currency),resourceId:dimensionId('limit',scope,product,rule.id.toLowerCase()),
        coverage:'resource' as const,...(resetAt ? {resetAt} : {})}
      if(rule.amount!==null) result.push(['spending_limit_amount',amount(rule.amount,true),details])
      if(rule.used!==null) result.push(['spending_limit_used',amount(rule.used),details])
    }
    return result
  }
}

const events=['api_tokens','api_pages','api_audio_seconds','api_audio_characters','api_connectors','api_libraries_tokens',
  'api_libraries_pages','api_libraries_audio','api_managed_index_storage_bytes','api_managed_index_written_bytes',
  'api_managed_index_searches','deployment_tokens','gpu_hour','reserved_instance','vibe_tokens','vibe_connectors','vibe_pages',
  'vibe_audio_seconds','vibe_audio_characters']
const mistralPrices:Adapter={
  path:'/v1/admin/usage',auth:'x-api-key',source:'mistral-prices',history:'month',allowEmpty:true,
  refreshMetrics:['monthly_metric_unit_price'],
  decode(row,ctx) {
    const period=previousUtcMonth(ctx.asOf)
    midnight(row.start_date,period.periodStart)
    midnight(row.end_date,period.periodEnd)
    if (row.prices!==null && !Array.isArray(row.prices)) return invalid()
    if (row.currency===null || row.prices===null) return []
    const code=currency(row.currency),seen=new Set<string>()
    return row.prices.map((raw):RawMetric=>{
      const price=object(raw)
      const resourceId=dimensionId('price',member(price.event_type,events),label(price.billing_metric),label(price.billing_group),
        member(price.api_zone,['global','us','eu']),member(price.service_tier,['standard','priority']))
      unique(seen,resourceId)
      return ['monthly_metric_unit_price',nonnegative(price.price),{...period,resourceId,currency:code,coverage:'resource'}]
    })
  }
}
export const mistralReports=[mistralRates,mistralTotal,mistralDetail,mistralSpending,mistralPrices] as const
