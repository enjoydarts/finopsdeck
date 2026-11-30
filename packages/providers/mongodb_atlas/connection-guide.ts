export const mongodbAtlasConnectionGuide = {
  url:'https://www.mongodb.com/docs/atlas/configure-api-access/',
  steps:[
    ['open','Atlas → Organizations → select the billing organization → Organization Settings'],
    ['copy','Organization ID','organizationId'],
    ['open','Identity & Access → Applications'],
    ['choose','Add new Service Account → Name → Description → Client Secret Expiration'],
    ['assign','Organization Permissions → Organization Billing Viewer'],
    ['choose','Create'],
    ['copy','Client ID','clientId'],
    ['copy','Client Secret','clientSecret']
  ]
} as const
