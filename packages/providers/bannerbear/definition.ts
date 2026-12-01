import type {ProviderDefinition,ProviderMetric,ProviderMetricMetadata} from '../src/provider-registration.ts'

export const docs={v5:'https://developers.bannerbear.com/v5/',v2:'https://developers.bannerbear.com/v2/',schema:'https://api.bannerbear.com/v5/openapi.json'}
export const regularKeys=['used_credits','credit_limit','remaining_credits'] as const
export const aiKeys=['ai_used_credits','ai_credit_limit','ai_remaining_credits'] as const
export const inventories=['image_templates','animation_templates','workflows','instant_urls','assets'] as const
export type Inventory=(typeof inventories)[number]|'projects'
export const inventoryKeys:Record<Inventory,readonly string[]>={
 image_templates:['image_templates'],animation_templates:['animation_templates'],workflows:['workflows'],
 instant_urls:['instant_urls','instant_url_renders','instant_url_render_limit'],assets:['assets','asset_bytes'],
 projects:['visible_projects','project_templates','project_image_proxy_enabled','project_web_sessions_enabled']
}
export const inventorySource=(k:Inventory)=>k==='projects'?'bannerbear-v2-projects':'bannerbear-v5-'+k.replaceAll('_','-')
const metrics:ProviderMetric[]=[
 ['used_credits','credits','gauge'],['credit_limit','credits','limit'],['remaining_credits','credits','balance'],
 ['ai_used_credits','credits','gauge'],['ai_credit_limit','credits','limit'],['ai_remaining_credits','credits','balance'],
 ...inventories.map((id):ProviderMetric=>[id,'count','gauge']),
 ['asset_bytes','bytes','gauge'],['instant_url_renders','count','gauge'],['instant_url_render_limit','count','limit'],
 ['visible_projects','count','gauge'],['current_project_templates','count','gauge'],['project_templates','count','gauge'],
 ['project_image_proxy_enabled','count','gauge'],['project_web_sessions_enabled','count','gauge']
]
function metadata(key:string):ProviderMetricMetadata{
 const scope=key==='visible_projects'||key.includes('credit')?'account':'resource'
 return {scope,grain:'instant',aggregation:'last',sourceDocsUrl:key.includes('project')?docs.v2:docs.schema}
}
export const bannerbearDefinition:ProviderDefinition={id:'bannerbear',name:'Bannerbear',category:'developer_tools',origin:'https://api.bannerbear.com',docsUrl:docs.v5,
 auth:'api_key',risk:'broad',resources:true,maxRequests:16,capabilities:['balance','usage','quota'],
 scopes:['V5 workspace key for account status; image_templates:read, animation_templates:read, workflows:read, instant_urls:read and assets:read for optional inventories. V2 master key for project list.'],
 metrics,metadata:Object.fromEntries(metrics.map(([key])=>[key,metadata(key)]))}
