import {cloudConvertDefinition} from '../../cloudconvert/definition.ts'
import {convertapiDefinition} from '../../convertapi/definition.ts'
import {pdfcoDefinition} from '../../pdfco/definition.ts'
import {gitlabDefinition} from '../../gitlab/definition.ts'
import type {ProviderDefinition} from '../../src/provider-registration.ts'

const token={category:'developer_tools',auth:'api_key',risk:'broad'} as const
const balance={semantic:'gauge',grain:'instant',scope:'account',aggregation:'last'} as const

export const nextSaasDefinitions:readonly ProviderDefinition[]=[
  cloudConvertDefinition,
  pdfcoDefinition,
  {...token,id:'pdfshift',name:'PDFShift',origin:'https://api.pdfshift.io',docsUrl:'https://docs.pdfshift.io/api-reference/credits/credits-usage',
    capabilities:['balance','quota','usage'],metrics:[['used_credits','credits','gauge'],['base_allowance','credits','limit'],
      ['effective_limit','credits','limit'],['remaining_credits','credits','balance']],metadata:{remaining_credits:balance}},
  convertapiDefinition,
  {...token,id:'bannerbear',name:'Bannerbear',origin:'https://api.bannerbear.com',docsUrl:'https://developers.bannerbear.com/v2/#account',
    capabilities:['quota','usage'],metrics:[['used_credits','credits','gauge'],['credit_limit','credits','limit']]},
  gitlabDefinition,
  {...token,id:'fastly',name:'Fastly',category:'cloud',auth:'api_token',risk:'read_only',origin:'https://api.fastly.com',
    docsUrl:'https://www.fastly.com/documentation/reference/api/account/invoices/',scopes:['global:read','Billing role'],capabilities:['cost'],
    history:'month',maxRequests:8,metrics:[['invoiced_amount','money','cost'],['invoiced_product_region_amount','money','cost']],
    metadata:{invoiced_amount:{scope:'account',grain:'monthly',aggregation:'sum',history:true},
      invoiced_product_region_amount:{scope:'resource',grain:'monthly',aggregation:'last',history:true}}}
]
