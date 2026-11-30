import type {ProviderDefinition,ProviderMetric} from '../../src/provider-registration.ts'

export const mailtrapStats = ['delivery','bounce','open','click','spam'] as const
const mailtrapMetrics: ProviderMetric[] = mailtrapStats.flatMap(name => [
  ['daily_' + name + '_count','emails','period_total'],
  ['daily_' + name + '_rate','percent','gauge']
])

const daily = {grain:'daily',scope:'account',history:true} as const
const keyId = {id:'keyId',labelKey:'keyId',kind:'text',required:true} as const
const apiKey = {id:'apiKey',labelKey:'apiKey',kind:'secret',required:true} as const
const fields = (id:string) => [{id,labelKey:id,kind:'text' as const,required:true},apiKey]

export const commsDefinitions: readonly ProviderDefinition[] = [
  {
    id:'telnyx',name:'Telnyx',category:'communication',auth:'api_token',risk:'broad',origin:'https://api.telnyx.com',
    docsUrl:'https://github.com/team-telnyx/telnyx-toolkit#-balance--payments',capabilities:['balance','quota'],
    metrics:[['account_balance','money','balance'],['available_credit','money','gauge'],['credit_limit','money','limit']]
  },
  {
    id:'bird',name:'Bird (MessageBird)',category:'communication',auth:'api_token',risk:'broad',origin:'https://rest.messagebird.com',
    docsUrl:'https://developers.messagebird.com/api/balance/',capabilities:['balance'],
    metrics:[['account_balance','money','balance'],['account_credits','credits','balance']]
  },
  {
    id:'plivo',name:'Plivo',category:'communication',auth:'basic',risk:'broad',origin:'https://api.plivo.com',
    docsUrl:'https://docs.plivo.com/docs/account/api/account',capabilities:['balance'],fields:fields('authId'),
    metrics:[['account_balance','money','balance']]
  },
  {
    id:'bulksms',name:'BulkSMS',category:'communication',auth:'basic',risk:'broad',origin:'https://api.bulksms.com',
    docsUrl:'https://www.bulksms.com/developer/json/v1/#tag/Profile',capabilities:['balance','quota'],fields:[keyId,apiKey],
    metrics:[['account_credits','credits','balance'],['credit_limit','credits','limit'],
      ['daily_message_limit','count','limit'],['daily_messages_remaining','count','gauge']]
  },
  {
    id:'mailtrap',name:'Mailtrap',category:'email',auth:'api_token',risk:'read_only',origin:'https://mailtrap.io',
    docsUrl:'https://mailtrap.io/blog/email-sending-stats-api-launch/',capabilities:['usage'],fields:fields('accountId'),
    scopes:['Email Sending account statistics'],history:'day',metrics:mailtrapMetrics,
    metadata:Object.fromEntries(mailtrapMetrics.map(([key,,kind]) => [key,{
      ...daily,aggregation:kind === 'period_total' ? 'sum' : 'last'
    }]))
  }
]
