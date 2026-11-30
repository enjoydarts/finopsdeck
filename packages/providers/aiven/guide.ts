export const aivenConnectionGuide = {
  url:'https://aiven.io/docs/platform/howto/manage-application-users',
  steps:[
    ['open','Aiven Console → Admin → Application users'],
    ['choose','Create application user → FinOpsDeck → Create application user'],
    ['open','Admin → Permissions → Grant permissions → Grant to users'],
    ['choose','FinOpsDeck → Resource → Organization'],
    ['assign','View billing (organization:billing:read) → Grant permissions'],
    ['open','Admin → Application users → FinOpsDeck → Authentication tokens'],
    ['choose','Generate token → Generate token'],
    ['copy','Application token','apiKey'],
    ['copy','User information → Organizations → Organization ID','organizationId']
  ]
} as const
