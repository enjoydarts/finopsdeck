import type { ConnectionGuide } from '../../src/provider-registration.ts'
import Vast from '../../vast_ai/messages/index.ts'
import Runpod from '../../runpod/messages/index.ts'
import Hyperstack from '../../hyperstack/messages/index.ts'
import Ionos from '../../ionos_cloud/messages/index.ts'
import Compute from '../../compute_network/messages/index.ts'
import Wasabi from '../../wasabi/messages/index.ts'
import Atlas from '../../atlas_cloud/messages/index.ts'

export const nextCloudGuides: readonly (readonly [string, ConnectionGuide])[] = [
  ['vast_ai',{
    url:'https://docs.vast.ai/api-reference/authentication',
    steps:[
      ['open','Vast.ai Console → API Keys'],
      ['choose','Create API Key'],
      ['assign','user_read'],
      ['copy','Vast.ai API key','apiKey']
    ]
  }],
  ['runpod',{
    url:'https://docs.runpod.io/get-started/credentials',
    steps:[
      ['open','Runpod Console → Settings → Credentials → API Keys'],
      ['choose','Create API Key'],
      ['assign','billing:read; account:read (optional)'],
      ['copy','Runpod API key','apiKey']
    ]
  }],
  ['hyperstack',{
    url:'https://docs.hyperstack.cloud/docs/resource-management/organization/',
    steps:[
      ['open','Hyperstack Console → API Keys'],
      ['assign','billing:view, billing:credit-view'],
      ['choose','Generate a New API Key'],
      ['copy','Hyperstack API key','apiKey']
    ]
  }],
  ['ionos_cloud',{
    url:'https://docs.ionos.com/cloud/set-up-ionos-cloud/management/identity-access-management/token-manager',
    steps:[
      ['assign','Contract Owner or Contract Admin with invoice access'],
      ['open','Data Center Designer → Management → Token Manager'],
      ['choose','Generate Token'],
      ['copy','Token Value','apiKey']
    ]
  }],
  ['compute_network',{
    url:'https://docs.compute.tech/api#balance',
    steps:[
      ['open','Compute Network dashboard → API keys'],
      ['choose','Create API key'],
      ['copy','Compute Network API key','apiKey']
    ]
  }],
  ['wasabi',{
    url:'https://docs.wasabi.com/apidocs/generating-a-wasabi-stats-api-key',
    steps:[
      ['assign','WasabiAccountStatsAccess'],
      ['assign','WasabiBucketStatsAccess'],
      ['open','Wasabi Console → Access Keys'],
      ['choose','Create New Access Key'],
      ['copy','Access Key','accessKeyId'],
      ['copy','Secret Key','secretAccessKey']
    ]
  }],
  ['atlas_cloud',{
    url:'https://www.atlascloud.ai/docs/public-api',
    steps:[
      ['open','Atlas Cloud Console → API Keys (personal owner, Team Account Admin or Finance)'],
      ['choose','Create a Model API key'],
      ['assign','Account balance read and account-level model billing read'],
      ['copy','Model API key','apiKey']
    ]
  }]
]

export const nextCloudMessages = {
  vast_ai:Vast,runpod:Runpod,hyperstack:Hyperstack,ionos_cloud:Ionos,compute_network:Compute,wasabi:Wasabi,atlas_cloud:Atlas
}
