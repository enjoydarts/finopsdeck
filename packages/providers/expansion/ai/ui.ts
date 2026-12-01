import type { ConnectionGuide } from '../../src/provider-registration.ts'
import aimlapi from '../../aimlapi/messages/index.ts'
import venice from '../../venice/messages/index.ts'
import tavily from '../../tavily/messages/index.ts'
import firecrawl from '../../firecrawl/messages/index.ts'
import novita from '../../novita/messages/index.ts'
import siliconflow from '../../siliconflow/messages/index.ts'
import nanogpt from '../../nanogpt/messages/index.ts'

export const aiMessages = {aimlapi,venice,tavily,firecrawl,novita,siliconflow,nanogpt}
export const aiGuides: readonly (readonly [string,ConnectionGuide])[] = [
  ['aimlapi',{
    url:'https://docs.aimlapi.com/faq/how-can-i-work-with-my-api-keys',
    steps:[['open','AI/ML API Dashboard → Keys → API Keys'],['choose','Create API Key → FinOpsDeck'],
      ['copy','Regular API key','apiKey'],
      ['open','AI/ML API Dashboard → Keys → Management Keys'],
      ['copy','Management key','managementKey']]
  }],
  ['venice',{
    url:'https://docs.venice.ai/guides/getting-started/generating-api-key',
    steps:[['open','Venice → Settings → API'],['choose','Generate New API Key → API Key Type → Admin'],
      ['choose','Generate'],['copy','Admin API key','apiKey']]
  }],
  ['tavily',{
    url:'https://app.tavily.com/',
    steps:[['open','Tavily Dashboard → API Keys'],['choose','+ → FinOpsDeck → Create'],
      ['copy','API key for the account','apiKey'],
      ['copy','Organization name','organizationName']]
  }],
  ['firecrawl',{
    url:'https://www.firecrawl.dev/app/api-keys',
    steps:[['open','Firecrawl Dashboard → team selector → API Keys'],['choose','Create New API Key → FinOpsDeck'],
      ['copy','Team API key','apiKey']]
  }],
  ['novita',{
    url:'https://novita.ai/settings/key-management',
    steps:[['open','Novita AI → Settings → Key Management'],['choose','Billing account → Create API Key'],
      ['copy','API key with access to billing details and transactions','apiKey']]
  }],
  ['siliconflow',{
    url:'https://docs.siliconflow.com/en/userguide/quickstart',
    steps:[['open','cloud.siliconflow.com → API Keys'],['choose','Create API Key'],
      ['copy','SiliconFlow international API key','apiKey']]
  }],
  ['nanogpt',{
    url:'https://docs.nano-gpt.com/authentication',
    steps:[['open','NanoGPT → Settings → Security → Management API tokens'],['assign','usage:read · api_keys:read'],
      ['copy','Management API token / API key','apiKey']]
  }]
]
