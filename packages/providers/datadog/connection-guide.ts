export const datadogConnectionGuide = {
  url:'https://docs.datadoghq.com/account_management/service-access-tokens/',
  steps:[
    ['open','Datadog parent organization → Plan & Usage → Usage → Overall'],
    ['copy','Datadog site (DD_SITE, for example datadoghq.eu for app.datadoghq.eu)','site'],
    ['copy','Currency of this organization’s Datadog cost report (three-letter code)','billingCurrency'],
    ['open','Organization Settings → Service Accounts → select a service account → Access Tokens → + New Token'],
    ['choose','Name and Expiration Date'],
    ['assign','Select Scopes → billing_read and usage_read → Save'],
    ['copy','Service Access Token secret','apiKey']
  ]
} as const
