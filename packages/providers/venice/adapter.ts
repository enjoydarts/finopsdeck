import {combineDecimals,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,type Unit} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {dimensionId} from '../src/usage-quantities.ts'

const usd = {currency:'USD'} as const
const nativeUnits:Readonly<Record<string,Unit>> = {tokens:'tokens',images:'images',chars:'characters',minutes:'minutes',seconds:'seconds'}
const instruments:ReadonlyMap<string,string> = new Map([
  ['USD','daily_ledger_usd_debits'],['DIEM','daily_ledger_diem_debits'],
  ['BUNDLED_CREDITS','daily_ledger_bundled_debits'],['EARNED_CREDITS','daily_ledger_earned_debits']
])
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const exampleKeyId = /^key_[a-z0-9_-]+$/i
const invalid = ():never => {throw new ProviderError('invalid_response')}
function number(value:unknown, signed=false) {
  if (!(value instanceof JsonNumber)) return invalid()
  const amount = decimal(value)
  if (!signed && amount.startsWith('-')) return invalid()
  return amount
}
function unique(seen:Set<string>,id:string) {
  if (seen.has(id)) invalid()
  seen.add(id)
}
export const veniceBalance:Adapter = {
  auth:'bearer',path:'/api/v1/billing/balance',source:'venice-balance',
  refreshMetrics:['usd_balance','diem_balance','diem_allocation','bundled_credits','earned_credits'],
  decode(row,ctx) {
    const balances = object(row.balances)
    if (typeof row.canConsume !== 'boolean' || ![null,'USD','DIEM','VCU','BUNDLED_CREDITS','EARNED_CREDITS'].includes(row.consumptionCurrency as string) ||
        !['diem','usd','bundledCredits','earnedCredits'].every(field => Object.hasOwn(balances,field))) invalid()
    const periodStart = ctx.asOf.slice(0,10)+'T00:00:00.000Z'
    const periodEnd = new Date(Date.parse(periodStart)+86_400_000).toISOString()
    const epoch = {periodStart,periodEnd,resetAt:periodEnd}
    const points:RawMetric[] = [['usd_balance',balances.usd === null ? '0' : number(balances.usd,true),usd]]
    if (balances.diem !== null) points.push(['diem_balance',number(balances.diem,true),epoch])
    points.push(['diem_allocation',number(row.diemEpochAllocation),epoch])
    for (const [field,key] of [['bundledCredits','bundled_credits'],['earnedCredits','earned_credits']] as const) {
      if (balances[field] !== null) points.push([key,number(balances[field],true),usd])
    }
    return points
  }
}

export const veniceAnalytics:Adapter = {
  auth:'bearer',path:'/api/v1/billing/usage-analytics',source:'venice-analytics',history:'day',
  window:'previous_utc_day_brevo',allowEmpty:true,
  refreshMetrics:['daily_usd_cost','daily_diem_used','daily_model_usd','daily_model_diem','daily_model_quantity',
    'daily_model_breakdown_usd','daily_model_breakdown_diem','daily_model_breakdown_quantity','daily_key_usd','daily_key_diem','daily_key_quantity'],
  decode(row,ctx) {
    const period = previousUtcDay(ctx.asOf)
    const date = period.periodStart.slice(0,10)
    const {byDate,byModel,byKey} = row
    if (!Array.isArray(byDate) || !Array.isArray(byModel) || !Array.isArray(byKey) || byDate.length > 1 ||
        row.lookback !== date+':'+date) return invalid()
    if (!byDate.length) return byModel.length || byKey.length ? invalid() : []
    const day = object(byDate[0])
    if (typeof day.date !== 'string' || day.date.slice(0,10) !== date ||
        (day.date !== date && !/^T00:00:00(?:\.0{1,9})?(?:Z|\+00:00)$/.test(day.date.slice(10)))) invalid()
    const points:RawMetric[] = [['daily_usd_cost',number(day.USD),{...period,...usd}],['daily_diem_used',number(day.DIEM),period]]
    const seen = new Set<string>()
    const modelUnits = new Set<string>()
    function detail(prefix:string,id:string,fiat:unknown,diem:unknown,quantity:unknown,unit?:Unit) {
      unique(seen,id)
      const scope = {...period,resourceId:id}
      points.push([prefix+'_usd',number(fiat),{...scope,...usd}],[prefix+'_diem',number(diem),scope])
      const amount = number(quantity)
      if (unit) points.push([prefix+'_quantity',amount,{...scope,unit}])
    }
    for (const raw of byModel) {
      const m = object(raw)
      if (typeof m.unitType !== 'string' || typeof m.modelName !== 'string' || (m.modelType !== null && typeof m.modelType !== 'string')) return invalid()
      const parts = m.modelType === null ? [m.modelName,m.unitType] : [m.modelType,m.modelName,m.unitType]
      const id = dimensionId('model',...parts)
      const unit = Object.hasOwn(nativeUnits,m.unitType) ? nativeUnits[m.unitType] : undefined
      modelUnits.add(m.unitType)
      detail('daily_model',id,m.totalUsd,m.totalDiem,m.totalUnits,unit)
      if (m.breakdown !== undefined) {
        if (!Array.isArray(m.breakdown)) return invalid()
        for (const rawPart of m.breakdown) {
          const part = object(rawPart)
          detail('daily_model_breakdown',dimensionId('model-part',...parts,part.type),part.usd,part.diem,part.units,unit)
        }
      }
    }
    const [single] = modelUnits
    const keyUnit = modelUnits.size === 1 && single && Object.hasOwn(nativeUnits,single) ? nativeUnits[single] : undefined
    for (const raw of byKey) {
      const key = object(raw)
      if (key.apiKeyId !== null && (typeof key.apiKeyId !== 'string' || (!uuid.test(key.apiKeyId) && !exampleKeyId.test(key.apiKeyId)))) return invalid()
      const id = key.apiKeyId === null ? 'web-app' : dimensionId('key',key.apiKeyId)
      detail('daily_key',id,key.totalUsd,key.totalDiem,key.totalUnits,keyUnit || undefined)
    }
    return points
  }
}

const pageSize = 100
const maxPages = 8
export const veniceLedger:Adapter = {
  auth:'bearer',path:'/api/v1/billing/usage-history?pageSize=100',source:'venice-usage-history',history:'day',
  window:'previous_utc_day_venice_history',pageParameter:'cursor_only',allowEmpty:true,refreshMetrics:[...instruments.values()],
  pagination:{maxRequests:maxPages,async read(http) {
    const entries:unknown[] = []
    const cursors = new Set<string>()
    let cursor:string | undefined
    for (let n=0;n<maxPages;n++) {
      const page = object(await http.get(cursor))
      if (!Array.isArray(page.data) || page.data.length > pageSize) return invalid()
      entries.push(...page.data)
      if (page.nextCursor === null) return {entries}
      if (typeof page.nextCursor !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(page.nextCursor) || !page.data.length) return invalid()
      unique(cursors,page.nextCursor)
      cursor = page.nextCursor
    }
    throw new ProviderError('invalid_response')
  }},
  decode(payload,ctx) {
    const period = previousUtcDay(ctx.asOf)
    const totals = new Map<string,string>()
    if (!Array.isArray(payload.entries)) return invalid()
    let previous = period.periodStart
    for (const raw of payload.entries) {
      const row = object(raw)
      const stamp = instant(row.timestamp)
      if (stamp < previous || stamp >= period.periodEnd || typeof row.currency !== 'string' || !instruments.has(row.currency) ||
          row.apiKeyId !== null && (typeof row.apiKeyId !== 'string' || !uuid.test(row.apiKeyId))) return invalid()
      previous = stamp
      const amount = number(row.amount,true)
      if (row.inferenceDetails !== null) {
        const request = object(row.inferenceDetails)
        if (typeof request.requestId !== 'string' || !request.requestId) return invalid()
      }
      // Null-key entries include web usage, credit purchases, grants and balance transfers.
      if (row.apiKeyId === null && row.inferenceDetails === null) continue
      if (amount !== '0' && !amount.startsWith('-')) continue
      const instrument = row.currency
      totals.set(instrument,combineDecimals(totals.get(instrument) ?? '0',amount,'subtract'))
    }
    return [...totals].map(([instrument,total]) => [instruments.get(instrument)!,total,
      instrument === 'DIEM' ? period : {...period,...usd}])
  }
}
