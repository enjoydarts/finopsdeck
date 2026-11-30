import type {ConnectionGuide} from '../../src/provider-registration.ts'

export const commsGuides: readonly (readonly [string,ConnectionGuide])[] = [
  ['telnyx',{
    url:'https://developers.telnyx.com/development/api-keys',
    steps:[['open','Telnyx Mission Control Portal → API Keys'],['choose','Create API key for the billing account'],
      ['copy','API key','apiKey']]
  }],
  ['bird',{
    url:'https://developers.messagebird.com/tutorials/getting-started-101/',
    steps:[['open','MessageBird Connectivity Dashboard → Developers → API access (REST)'],
      ['choose','Add access key → Live'],['copy','Live access key','apiKey']]
  }],
  ['plivo',{
    url:'https://docs.plivo.com/docs/account/api/account',
    steps:[['open','Plivo Console → Dashboard → Account credentials'],
      ['copy','Main account Auth ID','authId'],['copy','Auth Token','apiKey']]
  }],
  ['bulksms',{
    url:'https://www.bulksms.com/developer/json/v1/',
    steps:[['open','BulkSMS → Settings → Developers → API Tokens'],['choose','Create API token'],
      ['copy','Token ID','keyId'],['copy','Token secret','apiKey']]
  }],
  ['mailtrap',{
    url:'https://docs.mailtrap.io/developers/email-sending/stats',
    steps:[['open','Mailtrap → Settings → API Tokens'],
      ['choose','Add token → Email Sending → select the whole account'],
      ['copy','API token','apiKey'],['copy','Account URL → accounts/{account_id}','accountId']]
  }]
]
