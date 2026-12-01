import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const computeDocs='https://docs.compute.tech/api'
export const computeSources={balance:'compute-network-balance',models:'compute-network-models'} as const
export const computeModelKeys=['model_available','model_input_price_per_million_tokens','model_output_price_per_million_tokens'] as const
const balance:ProviderMetric[]=[['usd_balance','money','balance'],['remaining_credits','credits','gauge'],
 ['deposited_credits','credits','counter'],['spent_credits','credits','counter']]
const models:ProviderMetric[]=[['catalog_model_count','count','gauge'],[computeModelKeys[0],'count','gauge'],
 [computeModelKeys[1],'money_per_unit','gauge'],[computeModelKeys[2],'money_per_unit','gauge']]
const metadata:Record<string,ProviderMetricMetadata>={}
for(const [key,,kind] of balance)metadata[key]={scope:'account',grain:'instant',aggregation:'last',semantic:kind==='counter'?'cumulative':'gauge',history:false,sourceDocsUrl:computeDocs+'#balance'}
for(const [key] of models)metadata[key]={scope:'resource',grain:'instant',aggregation:'last',semantic:'gauge',history:false,sourceDocsUrl:computeDocs+'#models'}
export const computeNetworkDefinition:ProviderDefinition={
 id:'compute_network',name:'Compute Network',category:'cloud',origin:'https://api.compute.tech',auth:'api_key',risk:'broad',
 docsUrl:computeDocs+'#balance',scopes:['Inference API key for the owning Compute Network account'],
 fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true}],capabilities:['balance','usage'],resources:true,
 maxRequests:2,metrics:[...balance,...models],metadata
}
