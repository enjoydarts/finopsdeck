import {gitlabNamespaceAdapter} from '../../gitlab/adapter.ts'
import {decimal,object,ProviderError,utcCalendarMonth} from '../../../plugin-sdk/src/index.ts'
import type {Adapter} from '../../src/collectors.ts'

export const nextSaasAdapters:readonly (readonly [string,Adapter])[]=[
  ['cloudconvert',{path:'/v2/users/me',auth:'bearer',decode:row=>[['remaining_credits',decimal(object(row.data).credits,true)]]}],
  ['pdfco',{path:'/v1/account/credit/balance',auth:'x-api-key',decode:row=>[['remaining_credits',decimal(row.remainingCredits,true)]]}],
  ['pdfshift',{path:'/v3/credits/usage',auth:'x-api-key',decode(data){
    if (data.success===false) throw new ProviderError('invalid_response')
    const row=object(data.credits)
    return [['used_credits',decimal(row.used,true)],['base_allowance',decimal(row.base,true)],['effective_limit',decimal(row.total,true)],
      ['remaining_credits',decimal(row.remaining,true)]]
  }}],
  ['convertapi',{path:'/user',auth:'bearer',decode:row=>[['used_conversions',row.ConversionsConsumed],['included_conversions',row.ConversionsTotal]]}],
  ['bannerbear',{path:'/v2/account',auth:'bearer',decode:(row,ctx)=>{
    const window=utcCalendarMonth(ctx.asOf)
    return [['used_credits',decimal(row.api_usage,true),window],['credit_limit',decimal(row.api_quota,true),window]]
  }}],
  ['gitlab',gitlabNamespaceAdapter]
]
