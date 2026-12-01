import dynadot from '../../dynadot/messages/index.ts'
import namesilo from '../../namesilo/messages/index.ts'
import gandi from '../../gandi/messages/index.ts'
import dnsimple from '../../dnsimple/messages/index.ts'
import type {ConnectionGuide} from '../../src/provider-registration.ts'

export const domainMessages = {dynadot,namesilo,gandi,dnsimple}
export const domainGuides: readonly (readonly [string,ConnectionGuide])[] = [
  ['dynadot',{
    url:'https://www.dynadot.com/help/question/find-API-settings',
    steps:[['open','Dynadot → Tools → API'],['choose','Unlock Account'],
      ['assign','API → Set IP Address'],['copy','Production Key','apiKey']]
  }],
  ['namesilo',{
    url:'https://www.namesilo.com/api-reference',
    steps:[['open','NameSilo → Account → API Manager'],['choose','Generate API key'],
      ['copy','API key','apiKey'],['copy','Currency from order receipts (three-letter code)','orderCurrency']]
  }],
  ['gandi',{
    url:'https://api.gandi.net/docs/billing/',
    steps:[['open','Gandi Admin → Organizations → select the billing organization'],['choose','Sharing → Create a token'],
      ['assign','View billing admin. For domain inventory, optionally add See and renew domain names.'],
      ['copy','Organization personal access token','apiKey'],['copy','Optional organization ID to select the account explicitly','organizationId'],
      ['copy','Optional currency confirmed on this organization’s invoices','billingCurrency']]
  }],
  ['dnsimple',{
    url:'https://developer.dnsimple.com/v2/billing-charges/',
    steps:[['open','DNSimple → Account → API & Access'],['copy','Account ID','organizationId'],
      ['choose','Add scoped token (Solo Pro or higher)'],['assign','Billing: Read-only; Domains and Zones: Read-only for optional inventory'],
      ['copy','Account access token','apiKey'],
      ['copy','Currency from the account’s invoice','billingCurrency']]
  }]
]
