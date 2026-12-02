import {decimal,instant,JsonNumber,object,previousUtcDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'

const usd={currency:'USD'} as const
function invalid():never {throw new ProviderError('invalid_response')}
function integer(raw:unknown,signed=false):bigint {
  if(!(raw instanceof JsonNumber)) return invalid()
  const normalized=decimal(raw,!signed)
  if(normalized.includes('.')) return invalid()
  return BigInt(normalized)
}
function dollars(cents:bigint) { return decimal(String(cents)+'e-2') }
function confirmUsd(row:Record<string,unknown>) {
  if(Object.hasOwn(row,'currency') && row.currency!=='USD') invalid()
}
function complete(row:Record<string,unknown>,fields:readonly string[]) {
  confirmUsd(row)
  if(Object.keys(row).some(key=>key!=='currency' && !fields.includes(key))) invalid()
}
function envelope(row:Record<string,unknown>,field:string) {
  complete(row,[field])
  if(!Array.isArray(row[field])) return invalid()
  return row[field]
}
function opaque(raw:unknown,prefix='') {
  if(typeof raw!=='string' || !raw.startsWith(prefix) || raw.length<=prefix.length ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(raw) || /^lmk_/i.test(raw)) return invalid()
  return raw
}
function unique(seen:Set<string>,id:string) {
  if(seen.has(id)) invalid()
  seen.add(id)
}
export const matmulBilling:Adapter={
  path:'/v1/billing/',auth:'bearer',source:'matmul-billing',
  refreshMetrics:['credit_balance','spent_last_24h','purchased_last_24h','daily_spend_limit','instance_limit','min_topup',
    'max_topup','rolling_topup_limit','job_limit','account_frozen','account_verified','freeze_grace_remaining_hours'],
  decode(row,ctx) {
    complete(row,['balance_cents','frozen','frozen_reason','frozen_at','grace_hours_remaining','verified','limits','window_24h'])
    const limits=object(row.limits),window=object(row.window_24h)
    confirmUsd(limits)
    confirmUsd(window)
    if(typeof row.frozen!=='boolean' || typeof row.verified!=='boolean') invalid()
    const minimum=integer(limits.min_topup_cents),maximum=integer(limits.max_topup_cents)
    if(minimum>maximum) invalid()
    const points:RawMetric[]=[
      ['credit_balance',dollars(integer(row.balance_cents,true)),usd],
      ['spent_last_24h',dollars(integer(window.spent_24h_cents)),usd],
      ['purchased_last_24h',dollars(integer(window.purchased_24h_cents)),usd],
      ['daily_spend_limit',dollars(integer(limits.daily_spend_limit_cents)),usd],
      ['instance_limit',String(integer(limits.max_instances))],['min_topup',dollars(minimum),usd],['max_topup',dollars(maximum),usd],
      ['rolling_topup_limit',dollars(integer(limits.daily_topup_limit_cents)),usd],['job_limit',String(integer(limits.max_jobs))],
      ['account_frozen',row.frozen?'1':'0'],['account_verified',row.verified?'1':'0']
    ]
    if(row.frozen) {
      if(instant(row.frozen_at)>ctx.asOf || !(row.grace_hours_remaining instanceof JsonNumber)) invalid()
      const hours=decimal(row.grace_hours_remaining)
      if(hours.startsWith('-')) invalid()
      points.push(['freeze_grace_remaining_hours',hours])
    } else if(row.frozen_at!=null || row.grace_hours_remaining!=null) invalid()
    return points
  }
}

const cashKinds=new Map([['credit_purchase','daily_credit_purchase'],['adjustment','daily_adjustment'],
  ['refund','daily_refund'],['dispute','daily_dispute']])
function postedInstant(value:unknown) {
  const time=instant(value)
  // Preserve all nine fractional digits for ordering inside a millisecond.
  const digits=/\.(\d{1,9})(?:Z|[+-]\d\d:\d\d)$/.exec(String(value))?.[1]??''
  return time.slice(0,19)+'.'+digits.padEnd(9,'0')+'Z'
}
function entry(raw:unknown) {
  const row=object(raw)
  confirmUsd(row)
  const id=row.id instanceof JsonNumber ? String(integer(row.id)) : opaque(row.id)
  const kind=row.kind
  if(typeof kind!=='string' || kind!=='usage_charge' && !cashKinds.has(kind)) return invalid()
  const cents=integer(row.amount_cents,true),time=postedInstant(row.created_at)
  if(kind==='usage_charge' && cents>0n || kind==='credit_purchase' && cents<0n) invalid()
  const instance=row.instance_id==null ? undefined : opaque(row.instance_id,'ins_')
  const job=row.job_id==null ? undefined : opaque(row.job_id,'job_')
  const resourceId=kind==='usage_charge' && !(instance&&job) ?
    (instance ? 'instance/'+instance : job ? 'job/'+job : undefined) : undefined
  return {id,kind,cents,time,resourceId}
}
type Entry=ReturnType<typeof entry>
const ledgerPageSize=200, maxLedgerPages=8
export const matmulLedger:Adapter={
  path:'/v1/billing/ledger',auth:'bearer',source:'matmul-ledger',history:'day',allowEmpty:true,
  refreshMetrics:['daily_posted_usage_cost','daily_resource_usage_charge',...cashKinds.values()],
  pagination:{maxRequests:maxLedgerPages,async read(http,asOf) {
    const {periodStart,periodEnd}=previousUtcDay(asOf)
    const start=postedInstant(periodStart),end=postedInstant(periodEnd)
    const seen=new Set<string>(),entries:Entry[]=[]
    let before:string|undefined,previous:string|undefined
    for(let page=0;page<maxLedgerPages;page++){
      const rows=envelope(object(await http.get(before)),'entries')
      if(rows.length>ledgerPageSize) invalid()
      for(const raw of rows){
        const e=entry(raw)
        unique(seen,e.id)
        if(previous && e.time>previous) invalid()
        previous=e.time
        before=e.id
        if(e.time>=start && e.time<end) entries.push(e)
      }
      if(!rows.length || previous && previous<start) return {entries,date:periodStart.slice(0,10)}
    }
    return invalid()
  }},
  decode(row,ctx) {
    const date=previousUtcDay(ctx.asOf).periodStart.slice(0,10)
    if(row.date!==date || !Array.isArray(row.entries)) return invalid()
    const resources=new Map<string,bigint>(),cash=new Map<string,bigint>()
    let usage=0n
    for(const posting of row.entries as Entry[]){
      if(posting.kind==='usage_charge') {
        usage-=posting.cents
        if(posting.resourceId) resources.set(posting.resourceId,(resources.get(posting.resourceId)??0n)-posting.cents)
      }else cash.set(posting.kind,(cash.get(posting.kind)??0n)+posting.cents)
    }
    // A complete nonempty posting day with only wallet movements has zero usage debits.
    // An entirely empty day supplies no amount to publish.
    const scope={...usd,reportedDate:date}
    const points:RawMetric[]=row.entries.length?[['daily_posted_usage_cost',dollars(usage),scope]]:[]
    for(const [id,amount] of resources) points.push(['daily_resource_usage_charge',dollars(amount),{...scope,resourceId:id,coverage:'resource'}])
    for(const [kind,amount] of cash) points.push([cashKinds.get(kind)!,dollars(amount),scope])
    return points
  },
  decodeWithdrawnCosts(row,ctx) {
    // pagination.read returns this envelope only after proving both UTC day boundaries.
    const date=previousUtcDay(ctx.asOf).periodStart.slice(0,10)
    if(row.date!==date || !Array.isArray(row.entries)) return invalid()
    return row.entries.length ? [] : [{metricId:'matmul_cloud.daily_posted_usage_cost',resourceId:'account',
      reportedDate:date,observedAt:ctx.asOf}]
  }
}

export const matmulInstances:Adapter={
  path:'/v1/instances/',auth:'bearer',source:'matmul-instances',allowEmpty:true,
  refreshMetrics:['instance_hourly_rate','instance_gpu_count','instance_running_seconds','instance_accrued_cost'],
  decode(row) {
    const seen=new Set<string>(),points:RawMetric[]=[]
    for(const value of envelope(row,'instances')){
      const data=object(value),id=opaque(data.id,'ins_')
      confirmUsd(data);unique(seen,id)
      if(typeof data.status!=='string' || !['provisioning','running','error','deleting','deleted'].includes(data.status)) invalid()
      const scope={resourceId:'instance/'+id,coverage:'resource' as const}
      const estimate={...scope,quality:'estimated' as const}
      points.push(['instance_hourly_rate',dollars(integer(data.hourly_price_cents)),{...scope,...usd}],
        ['instance_gpu_count',String(integer(data.num_gpus)),scope],['instance_running_seconds',String(integer(data.running_seconds)),estimate],
        ['instance_accrued_cost',dollars(integer(data.accrued_cost_cents)),{...estimate,...usd}])
    }
    return points
  }
}
export const matmulOffers:Adapter={
  path:'/v1/offers/',auth:'bearer',source:'matmul-offers',allowEmpty:true,refreshMetrics:['offer_hourly_rate'],
  decode(row) {
    const seen=new Set<string>()
    return envelope(row,'offers').map((value):RawMetric=>{
      const data=object(value),id=opaque(data.id)
      confirmUsd(data);unique(seen,id)
      return ['offer_hourly_rate',dollars(integer(data.hourly_price_cents)),{...usd,resourceId:'offer/'+encodeURIComponent(id),coverage:'resource'}]
    })
  }
}
export const matmulReports=[matmulLedger,matmulInstances,matmulOffers] as const
