import {cloudConvertAdapter} from '../../cloudconvert/adapter.ts'
import {convertapiAdapter} from '../../convertapi/adapter.ts'
import {pdfcoAdapter} from '../../pdfco/adapter.ts'
import {gitlabNamespaceAdapter} from '../../gitlab/adapter.ts'
import {decimal,object,ProviderError,utcCalendarMonth} from '../../../plugin-sdk/src/index.ts'
import type {Adapter} from '../../src/collectors.ts'

export const nextSaasAdapters:readonly (readonly [string,Adapter])[]=[
  ['cloudconvert',cloudConvertAdapter],
  ['pdfco',pdfcoAdapter],
  ['pdfshift',{path:'/v3/credits/usage',auth:'x-api-key',decode(data){
    if (data.success===false) throw new ProviderError('invalid_response')
    const row=object(data.credits)
    return [['used_credits',decimal(row.used,true)],['base_allowance',decimal(row.base,true)],['effective_limit',decimal(row.total,true)],
      ['remaining_credits',decimal(row.remaining,true)]]
  }}],
  ['convertapi',convertapiAdapter],
  ['bannerbear',{path:'/v2/account',auth:'bearer',decode:(row,ctx)=>{
    const window=utcCalendarMonth(ctx.asOf)
    return [['used_credits',decimal(row.api_usage,true),window],['credit_limit',decimal(row.api_quota,true),window]]
  }}],
  ['gitlab',gitlabNamespaceAdapter]
]
