import { combineDecimals, createProviderHttp, decimal, instant, isVercelBreakdownText, isVercelConsumedUnit, object, previousPacificDay, ProviderError,
  vercelBreakdownMaxBytes, vercelBreakdownMaxGroups, type CollectionPage, type Manifest, type VercelChargeKind,
  type VercelCostBreakdownItem, type VercelProductUsageItem } from '../../plugin-sdk/src/index.ts'
import { addDecimal } from '../../pricing/src/decimal.ts'
import type { Adapter, RawMetric, ReadContext } from '../src/collectors.ts'
import { observations } from '../src/observations.ts'
import { addValue, dimensionId } from '../src/usage-quantities.ts'

export const vercelTeamIdPattern = /^team_[A-Za-z0-9_-]{1,100}$/
const vercelOrganizationIdPattern = /^org_[A-Za-z0-9_-]{1,100}$/
const vercelScopeIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,126}$/
export const vercelTeamBillingSource = 'vercel_team_billing'
const optionalCostFields = ['EffectiveCost','ListCost','ContractedCost'] as const

export function isVercelOrganizationScope(id: string) {
  return vercelScopeIdPattern.test(id) && !id.startsWith('team_')
}

export function resolveVercelBillingScope(credentials: Readonly<Record<string,string>>) {
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) throw new ProviderError('invalid_credentials')
  const {organizationId,teamId} = credentials
  if (typeof teamId === 'string' && organizationId === undefined && vercelTeamIdPattern.test(teamId)) {
    return {kind:'team' as const,id:teamId,resourceId:'team/' + teamId}
  }
  if (teamId === undefined && typeof organizationId === 'string' && isVercelOrganizationScope(organizationId)) {
    return {kind:'organization' as const,id:organizationId,resourceId:'organization/' + organizationId}
  }
  throw new ProviderError('invalid_credentials')
}

function vercelDayBoundary(value: unknown, expected: string): boolean {
  // Midnight has no fractional seconds, including precision finer than Date's milliseconds.
  return typeof value === 'string' && !/\.\d*[1-9]/.test(value) && instant(value) === expected
}

function classifyCharge(day: VercelChargeKind, row: Record<string,unknown>, amount: string): VercelChargeKind {
  const {ChargeCategory,ChargeClass} = row
  if (day === 'adjustment' || amount.startsWith('-') || ChargeClass === 'Correction' ||
      ChargeCategory === 'Adjustment' || ChargeCategory === 'Credit') return 'adjustment'
  if (day === 'unclassified' || ChargeClass !== null) return 'unclassified'
  if (ChargeCategory === 'Purchase' || ChargeCategory === 'Tax') return 'non_usage'
  return ChargeCategory === 'Usage' ? day : 'unclassified'
}

type BreakdownGroups = Map<string,VercelCostBreakdownItem>

function addBilledGroup(groups: BreakdownGroups | undefined, id: unknown, label: unknown, amount: string) {
  if (!groups || !isVercelBreakdownText(id) || !isVercelBreakdownText(label)) return undefined
  const existing = groups.get(id)
  if (existing ? existing.label !== label : groups.size >= vercelBreakdownMaxGroups) return undefined
  groups.set(id,{id,label,amount:existing ? addDecimal(existing.amount,amount) : amount})
  return groups
}

function addProductUsage(groups: Map<string,VercelProductUsageItem|null>, row: Record<string,unknown>, billed: string) {
  const {SkuId:id,ConsumedUnit:unit} = row
  if (typeof id !== 'string') return
  const prior = groups.get(id)
  if (prior === null) return // One ineligible row disqualifies this SKU for the entire day.
  const effectiveCost = row.EffectiveCost == null ? undefined : decimal(row.EffectiveCost)
  const quantity = row.ConsumedQuantity == null ? undefined : decimal(row.ConsumedQuantity)
  if (row.ChargeCategory !== 'Usage' || row.ChargeClass !== null || billed.startsWith('-') ||
      effectiveCost === undefined || combineDecimals(effectiveCost,billed,'subtract').startsWith('-') ||
      !isVercelConsumedUnit(unit) || (prior && prior.unit !== unit) || quantity === undefined || quantity.startsWith('-') ||
      (quantity === '0' && effectiveCost !== '0')) {
    groups.set(id,null)
    return
  }
  groups.set(id,{id,unit,quantity:prior ? addDecimal(prior.quantity,quantity) : quantity,
    effectiveCost:prior ? addDecimal(prior.effectiveCost,effectiveCost) : effectiveCost})
}

function boundedBreakdown<T extends object>(groups: Map<string,T|null> | undefined) {
  if (!groups) return undefined
  const items: T[] = []
  for (const id of [...groups.keys()].sort()) {
    const item = groups.get(id)
    if (item) items.push(item)
  }
  return new TextEncoder().encode(JSON.stringify(items)).byteLength <= vercelBreakdownMaxBytes ? items : undefined
}

function vercelDailyCharges(payload: Record<string,unknown>, ctx: ReadContext): RawMetric[] {
  if (!Array.isArray(payload.rows)) throw new ProviderError('invalid_response')
  if (!payload.rows.length) return []
  const {date:reportedDate,periodStart,periodEnd} = previousPacificDay(ctx.asOf)
  const window = {reportedDate,periodStart,periodEnd,coverage:'account' as const}
  const team = ctx.resourceId.startsWith('team/')
  const billingAccountId = ctx.resourceId.slice(team ? 'team/'.length : 'organization/'.length)
  let billedCost = '0'
  let productGroups: BreakdownGroups | undefined = new Map()
  const usageGroups = new Map<string,VercelProductUsageItem|null>()
  let teamGroups: BreakdownGroups | undefined = new Map()
  let teamUnallocated = '0'
  let vercelChargeKind: VercelChargeKind = 'usage'
  const costTotals: Record<(typeof optionalCostFields)[number],string | undefined> = {
    EffectiveCost:'0',ListCost:'0',ContractedCost:'0'
  }
  const consumed = new Map<string,string>()
  const priced = new Map<string,string>()
  let teamReportPayer: string | undefined
  for (const entry of payload.rows) {
    const row = object(entry)
    if (team) {
      const payer = row.BillingAccountId
      if (row.SubAccountId !== billingAccountId || typeof payer !== 'string' ||
          (payer !== billingAccountId && !vercelOrganizationIdPattern.test(payer)) ||
          (teamReportPayer !== undefined && payer !== teamReportPayer)) {
        throw new ProviderError('invalid_response')
      }
      teamReportPayer = payer
    } else if (row.BillingAccountId !== billingAccountId) {
      throw new ProviderError('invalid_response')
    }
    if (!vercelDayBoundary(row.ChargePeriodStart,window.periodStart) || !vercelDayBoundary(row.ChargePeriodEnd,window.periodEnd)) {
      throw new ProviderError('invalid_response')
    }
    if (row.BillingCurrency !== 'USD') throw new ProviderError('invalid_response')
    const amount = decimal(row.BilledCost)
    vercelChargeKind = classifyCharge(vercelChargeKind,row,amount)
    billedCost = addDecimal(billedCost,amount)
    productGroups = addBilledGroup(productGroups,row.SkuId,row.ServiceName,amount)
    if (productGroups) addProductUsage(usageGroups,row,amount)
    if (teamGroups) {
      if (row.SubAccountId === null) teamUnallocated = addDecimal(teamUnallocated,amount)
      else if (typeof row.SubAccountId === 'string' && vercelTeamIdPattern.test(row.SubAccountId)) {
        teamGroups = addBilledGroup(teamGroups,row.SubAccountId,row.SubAccountName,amount)
      } else teamGroups = undefined
    }
    for (const field of optionalCostFields) {
      const amount = row[field] == null ? undefined : decimal(row[field])
      const total = costTotals[field]
      costTotals[field] = total === undefined || amount === undefined ? undefined : combineDecimals(total,amount,'add')
    }
    for (const [field,quantityUnit,values] of [
      ['ConsumedQuantity','ConsumedUnit',consumed],['PricingQuantity','PricingUnit',priced]
    ] as const) {
      if ((row[field] == null) !== (row[quantityUnit] == null)) throw new ProviderError('invalid_response')
      if (row[field] != null) addValue(values,dimensionId(ctx.resourceId,row.SkuId,row[quantityUnit]),row[field])
    }
  }
  if (team && teamReportPayer !== billingAccountId) throw new ProviderError('vercel_organization_billed')
  const products = boundedBreakdown(productGroups)
  const productUsage = products && boundedBreakdown(usageGroups)
  const teams = boundedBreakdown(teamGroups)
  const {EffectiveCost:effectiveCost,ListCost:listCost,ContractedCost:contractedCost} = costTotals
  const money = {...window,currency:'USD'}
  const metrics: RawMetric[] = [['daily_billed_cost',billedCost,{
    ...money,costEvidence:{billedCost,vercelChargeKind,billingAccountId,focusInputVersion:'1.3',
      ...(products || teams ? {vercelBreakdown:{...(products && {products}),...(productUsage && {productUsage}),
        ...(teams && {teams,teamUnallocated})}} : {}),
      ...(effectiveCost === undefined ? {} : {effectiveCost}),
      ...(listCost === undefined ? {} : {listCost}),
      ...(contractedCost === undefined ? {} : {contractedCost})}
  }]]
  if (effectiveCost !== undefined) metrics.push(['daily_effective_cost',effectiveCost,money])
  for (const [id,values] of [['daily_consumed_quantity',consumed],['daily_pricing_quantity',priced]] as const) {
    for (const [resourceId,quantity] of values) metrics.push([id,quantity,{...window,resourceId,coverage:'resource'}])
  }
  return metrics
}

export const vercelOrganizationBilling: Adapter = {
  auth:'bearer',path:'/v1/billing/charges?orgId={organizationId}',responseFormat:'jsonl',
  window:'previous_pacific_day_from_to',history:'day',allowEmpty:true,decode:vercelDailyCharges
}

export async function collectVercelBilling(manifest: Manifest, credentials: Record<string,string>, asOf: string,
  fetcher: typeof fetch, historyObservedAt?: string, receivedAt?: () => string): Promise<CollectionPage> {
  const scope = resolveVercelBillingScope(credentials)
  const adapter = scope.kind === 'team'
    ? {...vercelOrganizationBilling,path:'/v1/billing/charges?teamId=' + encodeURIComponent(scope.id)}
    : vercelOrganizationBilling
  const http = createProviderHttp(manifest,adapter,credentials,fetcher,undefined,asOf)
  try {
    const payload = object(await http.get())
    const observedAt = receivedAt ? instant(receivedAt(),true) : historyObservedAt ?? asOf
    const ctx = {manifest,asOf,resourceId:scope.resourceId}
    let raw: RawMetric[]
    try {
      raw = adapter.decode(payload,ctx)
    } catch (cause) {
      if (scope.kind !== 'team' || !(cause instanceof ProviderError) || cause.code !== 'vercel_organization_billed') throw cause
      const {periodStart,periodEnd} = previousPacificDay(asOf)
      const error = cause.code
      return {
        observations:[],error,sources:[{id:vercelTeamBillingSource,status:'unavailable',error}],
        teamBillingScopeChange:{teamResourceId:scope.resourceId,periodStart,periodEnd,observedAt}
      }
    }
    if (!raw.length) {
      const {periodStart,periodEnd} = previousPacificDay(asOf)
      return {observations:[],vercelEmptyBillingDay:{resourceId:scope.resourceId,periodStart,periodEnd,observedAt},
        ...(scope.kind === 'team' && {sources:[{id:vercelTeamBillingSource,status:'no_data'}]})}
    }
    const points = observations({...ctx,asOf:observedAt},raw)
    return scope.kind === 'organization' ? {observations:points} : {
      observations:points,sources:[{id:vercelTeamBillingSource,status:'available'}]
    }
  } catch (cause) {
    if (scope.kind !== 'team' || !(cause instanceof ProviderError)) throw cause
    const error = cause.httpStatus === 404 ? 'vercel_team_report_unavailable' : cause.code
    const sources = [{id:vercelTeamBillingSource,status:'unavailable' as const,error}] as const
    if (historyObservedAt !== undefined && error === 'vercel_team_report_unavailable') return {observations:[],sources,error}
    throw new ProviderError(error,cause.retryAt,cause.httpStatus,sources)
  }
}
