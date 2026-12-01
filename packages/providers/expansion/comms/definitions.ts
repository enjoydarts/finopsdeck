import {bulkSmsDefinition} from '../../bulksms/definition.ts'
import {mailtrapDefinition} from '../../mailtrap/definition.ts'
import {plivoDocs,plivoMetadata,plivoMetrics} from '../../plivo/definition.ts'
import {telnyxMetrics,telnyxSpec} from '../../telnyx/definition.ts'
import type {ProviderDefinition} from '../../src/provider-registration.ts'
import {birdDefinition} from '../../bird/definition.ts'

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
  bulkSmsDefinition,
  mailtrapDefinition
]
