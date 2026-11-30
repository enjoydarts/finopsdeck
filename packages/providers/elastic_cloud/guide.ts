export const elasticCloudConnectionGuide = {
  url:'https://www.elastic.co/docs/deploy-manage/api-keys/elastic-cloud-api-keys',
  steps:[
    ['open','Elastic Cloud Console → Organization'],
    ['copy','Organization ID','organizationId'],
    ['open','Organization → API keys'],
    ['choose','Create API key → Name: FinOpsDeck → Expiration'],
    ['assign','Organization role → Billing admin'],
    ['choose','Create API key'],
    ['copy','Generated Elastic Cloud API key','apiKey']
  ]
} as const
