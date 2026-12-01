import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

const dailyAccount = {grain:'daily',scope:'account',history:true} as const
export const atlasBalanceFields = [
  ['available','available_balance'],['cash','cash_balance'],['bonus','bonus_balance'],
  ['subscription_bonus','subscription_bonus_balance'],['frozen','frozen_balance']
] as const
export const atlasGrantFields = [
  ['granted','credit_line_granted'],['used','credit_line_used'],
  ['remaining_overdraft','credit_line_remaining'],['overdrawn','credit_line_overdrawn']
] as const
export const atlasQuantityFields = [
  ['requests','requests','requests'],['tokens.input','input_tokens','tokens'],['tokens.output','output_tokens','tokens'],
  ['tokens.total','total_tokens','tokens'],['tokens.cache_creation','cache_creation_tokens','tokens'],
  ['tokens.cache_creation_1h','cache_creation_1h_tokens','tokens'],['tokens.cache_read','cache_read_tokens','tokens'],
  ['tokens.input_image','image_input_tokens','tokens'],['tokens.output_image','image_output_tokens','tokens'],
  ['images.count','images','images'],['video.seconds','video_seconds','seconds']
] as const

export const atlasDefinition:ProviderDefinition = {
    category:'cloud',id:'atlas_cloud',name:'Atlas Cloud',origin:'https://api.atlascloud.ai',
    docsUrl:'https://www.atlascloud.ai/docs/public-api',auth:'api_key',risk:'broad',
    scopes:['Account balance read','Account-level model billing read'],capabilities:['balance','cost','usage'],resources:true,maxRequests:9,history:'day',
    metrics:[...atlasBalanceFields.map(([,key]):ProviderMetric=>[key,'money','balance']),
      ...atlasGrantFields.map(([,key]):ProviderMetric=>[key,'money','gauge']),['daily_model_cost','money','cost'],
      ['daily_model_key_cost','money','gauge'],...['daily_','daily_model_key_'].flatMap(prefix=>
        atlasQuantityFields.map(([,key,unit]):ProviderMetric=>[prefix+key,unit,'period_total']))],
    metadata:{...Object.fromEntries([...atlasBalanceFields,...atlasGrantFields].map(([,key])=>[key,
        {scope:'account',grain:'instant',aggregation:'last',sourceDocsUrl:'https://www.atlascloud.ai/docs/public-api/balance'}])),
      daily_model_cost:{...dailyAccount,aggregation:'sum',sourceDocsUrl:'https://www.atlascloud.ai/docs/public-api/model-costs'},
      daily_model_key_cost:{grain:'daily',scope:'resource',history:true,aggregation:'none',sourceDocsUrl:'https://www.atlascloud.ai/docs/public-api/model-costs'},
      ...Object.fromEntries(atlasQuantityFields.flatMap(([,key])=>[
        ['daily_'+key,{...dailyAccount,aggregation:'sum',sourceDocsUrl:'https://www.atlascloud.ai/docs/public-api/model-usage'}],
        ['daily_model_key_'+key,{grain:'daily',scope:'resource',history:true,aggregation:'none',sourceDocsUrl:'https://www.atlascloud.ai/docs/public-api/model-usage'}]
      ]))}
  }
