export const clickHouseCloudConnectionGuide = {
  url:'https://clickhouse.com/docs/products/cloud/features/admin-features/api/openapi',
  steps:[
    ['open','ClickHouse Cloud Console → Organization → Users and roles → Roles'],
    ['choose','Create new role → FinOpsDeck Billing Reader'],
    ['assign','Allow → Organization → Access organization (control-plane:organization:view)'],
    ['assign','Organization → View billing (control-plane:organization:view-billing)'],
    ['choose','Create role'],
    ['open','Organization → API keys → New API key'],
    ['choose','Key name → FinOpsDeck → Expiration'],
    ['assign','Permissions → FinOpsDeck Billing Reader'],
    ['choose','Generate API Key'],
    ['copy','Key ID','keyId'],
    ['copy','Key secret','apiKey'],
    ['copy','Organization menu → Organization details → Copy Organization ID','organizationId']
  ]
} as const
