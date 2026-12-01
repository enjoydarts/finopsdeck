import type {ProviderDefinition} from '../src/provider-registration.ts'

const docs='https://developer.pdf.co/api/account-balance-info'
export const pdfcoDefinition:ProviderDefinition={
  id:'pdfco',name:'PDF.co',category:'developer_tools',origin:'https://api.pdf.co',docsUrl:docs,
  auth:'api_key',risk:'broad',capabilities:['balance'],maxRequests:1,
  metrics:[['remaining_credits','credits','balance']],
  metadata:{remaining_credits:{semantic:'gauge',grain:'instant',scope:'account',aggregation:'last',history:false,sourceDocsUrl:docs}}
}
