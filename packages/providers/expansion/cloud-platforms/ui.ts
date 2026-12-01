import type { ConnectionGuide } from '../../src/provider-registration.ts'
import Heroku from '../../heroku/messages/index.ts'
import Northflank from '../../northflank/messages/index.ts'
import MatMul from '../../matmul_cloud/messages/index.ts'
import Aircloud from '../../aircloud/messages/index.ts'
import GetBlock from '../../getblock/messages/index.ts'
import Hanzo from '../../hanzo/messages/index.ts'

export const platformCloudGuides: readonly (readonly [string, ConnectionGuide])[] = [
  ['heroku',{
    url:'https://devcenter.heroku.com/articles/oauth#direct-authorization',
    steps:[
      ['open','Heroku CLI → personal account'],
      ['run','heroku authorizations:create --description FinOpsDeck --scope identity'],
      ['copy','Personal authorization token','apiKey'],
      ['copy','Heroku billing statement → three-letter currency','billingCurrency']
    ]
  }],
  ['northflank',{
    url:'https://northflank.com/docs/v1/application/secure/grant-api-access',
    steps:[
      ['open','Northflank → Team or organisation → API tokens'],
      ['assign','Organisation → Admin → Billing → Read'],
      ['choose','Create a token using the billing-read role'],
      ['copy','Billing-read API token','apiKey']
    ]
  }],
  ['matmul_cloud',{
    url:'https://matmul.cloud/docs/api#authentication',
    steps:[
      ['open','MatMul Console → CLI & API'],
      ['choose','Create an account owner API key'],
      ['copy','API key','apiKey']
    ]
  }],
  ['aircloud',{
    url:'https://docs.aircloud.dev/account/api-keys',
    steps:[
      ['open','Aircloud Dashboard → API Keys'],
      ['assign','Finance role for the billing organization'],
      ['copy','API key','apiKey'],
      ['copy','Aircloud Billing → account UUID','billingAccountUuid']
    ]
  }],
  ['getblock',{
    url:'https://docs.getblock.dev/platform-api/api-reference/get-balance/',
    steps:[
      ['open','GetBlock Dashboard → Platform API Keys'],
      ['choose','Create Platform API key'],
      ['copy','Platform API key','apiKey']
    ]
  }],
  ['hanzo',{
    url:'https://docs.hanzo.ai/docs/api-keys/',
    steps:[
      ['open','Hanzo Platform → API Keys'],
      ['choose','Create a secret key in the billing account'],
      ['copy','Secret API key','apiKey']
    ]
  }]
]

export const platformCloudMessages = {
  heroku:Heroku,northflank:Northflank,matmul_cloud:MatMul,aircloud:Aircloud,getblock:GetBlock,hanzo:Hanzo
}
