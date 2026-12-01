import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

const docs='https://docs.siliconflow.com/en/api-reference/'
export const walletFields=[
  ['totalBalance','total_balance'],['chargeBalance','charge_balance'],['balance','credit_balance']
] as const
const walletMetrics:ProviderMetric[]=walletFields.map(([,key])=>[key,'money','balance'])
const metrics:ProviderMetric[]=[...walletMetrics,['visible_model_count','count','gauge'],['model_listed','count','gauge']]
export const siliconflowDefinition:ProviderDefinition={
  id:'siliconflow',name:'SiliconFlow',category:'ai',origin:'https://api.siliconflow.com',
  docsUrl:docs+'userinfo/get-user-info',auth:'api_key',risk:'broad',capabilities:['balance'],resources:true,
  maxRequests:2,metrics,metadata:Object.fromEntries(metrics.map(([key])=>[key,{
    scope:key==='model_listed'?'resource':'account',grain:'instant',aggregation:'last',history:false,
    sourceDocsUrl:docs+(key==='visible_model_count'||key==='model_listed'?'models/get-model-list':'userinfo/get-user-info')
  }]))
}
