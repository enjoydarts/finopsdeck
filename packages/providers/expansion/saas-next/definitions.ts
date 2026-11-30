import type {ProviderDefinition} from '../../src/provider-registration.ts'

const token={category:'developer_tools',auth:'api_key',risk:'broad'} as const
const balance={semantic:'gauge',grain:'instant',scope:'account',aggregation:'last'} as const
const gitlabDocs='https://docs.gitlab.com/api/namespaces/#get-a-namespace'
export const nextSaasDefinitions:readonly ProviderDefinition[]=[
  {...token,id:'cloudconvert',name:'CloudConvert',risk:'read_only',scopes:['user.read'],origin:'https://api.cloudconvert.com',
    docsUrl:'https://cloudconvert.com/docs/api-reference/users',capabilities:['balance'],
    metrics:[['remaining_credits','credits','balance']],metadata:{remaining_credits:balance}},
  {...token,id:'pdfco',name:'PDF.co',origin:'https://api.pdf.co',docsUrl:'https://developer.pdf.co/api/account-balance-info',
    capabilities:['balance'],metrics:[['remaining_credits','credits','balance']],metadata:{remaining_credits:balance}},
  {...token,id:'pdfshift',name:'PDFShift',origin:'https://api.pdfshift.io',docsUrl:'https://docs.pdfshift.io/api-reference/credits/credits-usage',
    capabilities:['balance','quota','usage'],metrics:[['used_credits','credits','gauge'],['base_allowance','credits','limit'],
      ['effective_limit','credits','limit'],['remaining_credits','credits','balance']],metadata:{remaining_credits:balance}},
  {...token,id:'convertapi',name:'ConvertAPI',auth:'api_token',origin:'https://v2.convertapi.com',docsUrl:'https://www.convertapi.com/docs/user-information',
    capabilities:['quota','usage'],scopes:['Master Token'],metrics:[['used_conversions','count','gauge'],['included_conversions','count','limit']]},
  {...token,id:'bannerbear',name:'Bannerbear',origin:'https://api.bannerbear.com',docsUrl:'https://developers.bannerbear.com/v2/#account',
    capabilities:['quota','usage'],metrics:[['used_credits','credits','gauge'],['credit_limit','credits','limit']]},
  {...token,id:'gitlab',name:'GitLab.com',auth:'api_token',risk:'read_only',origin:'https://gitlab.com',docsUrl:gitlabDocs,
    scopes:['read_api'],capabilities:['usage'],fields:[{id:'apiKey',kind:'secret',labelKey:'apiKey',required:true},
      {id:'organizationId',kind:'text',labelKey:'organizationId',required:true}],
    metrics:[['used_seats','count','gauge'],['peak_seats','count','gauge'],['billable_members','count','gauge'],
      ['compute_minutes','minutes','gauge'],['monthly_compute_minutes','minutes','gauge'],['purchased_compute_minutes','minutes','gauge']]},
  {...token,id:'fastly',name:'Fastly',category:'cloud',auth:'api_token',risk:'read_only',origin:'https://api.fastly.com',
    docsUrl:'https://www.fastly.com/documentation/reference/api/account/invoices/',scopes:['global:read','Billing role'],capabilities:['cost'],
    history:'month',maxRequests:8,metrics:[['invoiced_amount','money','cost'],['invoiced_product_region_amount','money','cost']],
    metadata:{invoiced_amount:{scope:'account',grain:'monthly',aggregation:'sum',history:true},
      invoiced_product_region_amount:{scope:'resource',grain:'monthly',aggregation:'last',history:true}}}
]
