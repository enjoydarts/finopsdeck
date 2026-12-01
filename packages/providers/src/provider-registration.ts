import type {Capability, ConnectionDefinition, CredentialField, MetricKind, Unit} from '../../plugin-sdk/src/types.ts'
import type {MetricDefinition} from '../../plugin-sdk/src/metric-definitions.ts'

export type ProviderMetric = readonly [key:string,unit:Unit,kind:MetricKind]
export type ProviderMetricMetadata = Partial<Pick<MetricDefinition,'grain'|'scope'|'aggregation'|'semantic'|'serviceKey'|'sourceDocsUrl'>> & {
  history?:boolean
}

export interface ProviderDefinition {
  id:string
  name:string
  category:string
  docsUrl:string
  capabilities:readonly Capability[]
  origin?:string | readonly string[]
  auth:ConnectionDefinition['kind']
  risk:ConnectionDefinition['risk']
  scopes?:readonly string[]
  fields?:readonly CredentialField[]
  connections?:readonly ConnectionDefinition[]
  minIntervalSeconds?:number
  maxRequests?:number
  metrics:readonly ProviderMetric[]
  metadata?:Readonly<Partial<Record<string,ProviderMetricMetadata>>>
  history?:'day' | 'month'
  resources?:boolean
}

type Step =
  | readonly [action:'open' | 'choose' | 'assign' | 'run' | 'policy',label:string]
  | readonly [action:'copy',source:string,field:string]

export interface ConnectionGuide {
  readonly url:string
  readonly steps:readonly Step[]
}
