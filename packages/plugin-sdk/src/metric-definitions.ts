import {metricUnits, ProviderError, type Unit} from './types.ts'
import {combineDecimals,decimal,instant,object} from './validation.ts'

export const capabilityKeys = ['billing','usage','quotas','resources','balance','historicalUsage','pricing','nativeFocus'] as const
export type CapabilityKey = typeof capabilityKeys[number]
export type CapabilityState = 'supported' | 'unsupported' | 'unknown' | 'permission_required' | 'plan_required'
export type CapabilityReport = Readonly<Record<CapabilityKey,CapabilityState>>
export type VerificationLevel = 'verified' | 'beta' | 'experimental' | 'planned'

export interface ProviderAccessRequirement {
  readonly capabilities: readonly CapabilityKey[]
  readonly connectionMethodId?: string
  readonly descriptionKey: string
  readonly docsUrl: string
  readonly reviewedOn: string
}

export interface MetricDefinition {
  readonly key: string
  readonly labelKey: string
  readonly serviceKey: string
  readonly semantic: 'delta' | 'cumulative' | 'gauge' | 'money' | 'status' | 'ratio'
  readonly display: 'currency' | 'counter' | 'gauge' | 'quota' | 'status'
  readonly unit: Unit | 'status'
  /** Within one metric, unit, currency, scope and series, over disjoint windows. */
  readonly aggregation: 'sum' | 'avg' | 'max' | 'last' | 'none'
  readonly grain: 'hourly' | 'daily' | 'monthly' | 'instant' | 'unknown'
  readonly scope: 'account' | 'project' | 'resource' | 'unknown'
  readonly capabilities: Readonly<{history:boolean; forecast:boolean; alert:boolean}>
  readonly sourceDocsUrl: string | null
}

export interface ProviderContract {
  readonly id: string
  readonly name: string
  readonly sdkVersion: string
  readonly adapterVersion: string
  readonly authMethods: readonly string[]
  readonly docsUrl: string
  readonly verification: VerificationLevel
  readonly verificationByCapability: Readonly<Partial<Record<CapabilityKey, VerificationLevel>>>
  /** Published plan, account or permission requirements, independent of live verification. */
  readonly accessRequirements?: readonly ProviderAccessRequirement[]
  readonly verificationEvidence: readonly {
    feature: CapabilityKey
    source: string
    checkedAt: string
    scope: string
    plan: string | null
  }[]
  readonly capabilities: CapabilityReport
  readonly metrics: readonly MetricDefinition[]
}

export type ProviderSyncRequest = (
  | {kind:'snapshot'; cursor?:string; receivedAt?:() => string; sourceRetryAt?:Readonly<Record<string,number>>}
  | {kind:'history'; date:string; cursor?:string; receivedAt?:() => string}
) & {observedAt:string; signal?:AbortSignal}

export type MetricObservation = {
  readonly connectionId: string
  readonly metricKey: string
  readonly scopeId: string
  readonly dimensions: Readonly<Record<string,string>>
  readonly quality: 'actual' | 'estimated' | 'manual'
  readonly observedAt: string
  readonly windowStart: string | null
  readonly windowEnd: string | null
} & ({readonly kind:'numeric'; readonly value:string | null} | {readonly kind:'status'; readonly value:string | null})

export function validateMetricDefinition(value: unknown): asserts value is MetricDefinition {
  const def = object(value)
  const caps = object(def.capabilities)
  const enums = {
    semantic:['delta','cumulative','gauge','money','status','ratio'],display:['currency','counter','gauge','quota','status'],
    aggregation:['sum','avg','max','last','none'],grain:['hourly','daily','monthly','instant','unknown'],
    scope:['account','project','resource','unknown'],unit:[...metricUnits,'status']
  }
  if (Object.entries(enums).some(([key,values]) => !values.includes(def[key] as string)) ||
      ['key','labelKey','serviceKey'].some(key => typeof def[key] !== 'string' || !def[key].trim()) ||
      ['history','forecast','alert'].some(key => typeof caps[key] !== 'boolean') ||
      (def.semantic === 'status') !== (def.display === 'status') || (def.semantic === 'status') !== (def.unit === 'status') ||
      (def.aggregation === 'sum' && (!['money','delta'].includes(String(def.semantic)) || ['instant','unknown'].includes(String(def.grain)) || def.scope === 'unknown')) ||
      (def.sourceDocsUrl !== null && (typeof def.sourceDocsUrl !== 'string' || !URL.canParse(def.sourceDocsUrl) || new URL(def.sourceDocsUrl).protocol !== 'https:'))) {
    throw new ProviderError('invalid_manifest')
  }
}

export function validateMetricObservation(def: MetricDefinition, value: unknown): asserts value is MetricObservation {
  const row = object(value)
  if (row.metricKey !== def.key || [row.connectionId,row.scopeId].some(v => typeof v !== 'string' || !v.trim()) ||
      !['actual','estimated','manual'].includes(String(row.quality)) ||
      Object.values(object(row.dimensions)).some(v => typeof v !== 'string') ||
      row.kind !== (def.semantic === 'status' ? 'status' : 'numeric') ||
      (row.value !== null && typeof row.value !== 'string')) throw new ProviderError('invalid_response')
  instant(row.observedAt)
  const start = row.windowStart === null ? null : instant(row.windowStart)
  const end = row.windowEnd === null ? null : instant(row.windowEnd)
  if (start && end && start >= end) throw new ProviderError('invalid_response')
  if (row.kind === 'numeric' && row.value !== null) decimal(row.value)
}

/** A decrease may be a reset. Its interval delta cannot be recovered from these two samples. */
export function counterDelta(previous: string, current: string): string | null {
  const start = decimal(previous)
  const end = decimal(current)
  if (start.startsWith('-') || end.startsWith('-')) throw new ProviderError('invalid_response')
  const difference = combineDecimals(end,start,'subtract')
  return difference.startsWith('-') ? null : difference
}
