import {plivoDocs,plivoMetadata,plivoMetrics} from '../../plivo/definition.ts'
import {telnyxMetrics,telnyxSpec} from '../../telnyx/definition.ts'
import type {ProviderDefinition,ProviderMetric} from '../../src/provider-registration.ts'
import {birdDefinition} from '../../bird/definition.ts'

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
    docsUrl:telnyxSpec,capabilities:['balance','quota','usage'],scopes:['Account Management: Read','Reporting: Read'],
    history:'day',resources:true,maxRequests:8,metrics:telnyxMetrics
  },
  birdDefinition,
  {
    id:'plivo',name:'Plivo',category:'communication',auth:'basic',risk:'broad',origin:'https://api.plivo.com',
    docsUrl:plivoDocs,capabilities:['balance','cost','usage'],fields:fields('authId'),history:'day',maxRequests:8,
    metrics:plivoMetrics,metadata:plivoMetadata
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
