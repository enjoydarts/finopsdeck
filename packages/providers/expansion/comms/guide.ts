import type {ConnectionGuide} from '../../src/provider-registration.ts'

export const commsGuides: readonly (readonly [string,ConnectionGuide])[] = [
  ['telnyx',{
    url:'https://developers.telnyx.com/development/api-keys',
    steps:[['open','Telnyx Mission Control Portal → API Keys'],['choose','Create API key for the billing account'],
      ['copy','API key','apiKey']]
  }],
  ['bird',{
    url:'https://bird.com/docs/guides/authentication',
    steps:[['choose','Bird workspace key for usage, or MessageBird Connectivity live REST access key for legacy reporting'],
      ['assign','Bird workspace read and read access to the required product statistics'],
      ['copy','Regional workspace key or legacy live REST access key','apiKey']]
  }],
  ['plivo',{
    url:'https://www.plivo.com/docs/account/api/usage-summary',
    steps:[['open','Plivo Console → Dashboard → Account credentials'],
      ['copy','Main account Auth ID (MA)','authId'],['copy','Auth Token','apiKey']]
  }],
  ['bulksms',{
    url:'https://www.bulksms.com/developer/json/v1/',
    steps:[['open','BulkSMS → Settings → Developers → API Tokens'],['choose','Create API token'],
      ['copy','Token ID','keyId'],['copy','Token secret','apiKey']]
  }],
  ['mailtrap',{
    url:'https://docs.mailtrap.io/api-docs',
    steps:[['open','Mailtrap → Settings → API Tokens'],
      ['choose','Add token → select the account'],
      ['assign','Email Sending Domains → Viewer'],
      ['assign','Account → Viewer'],
      ['copy','API token','apiKey'],['copy','Account URL → accounts/{account_id}','accountId']]
  }]
]
