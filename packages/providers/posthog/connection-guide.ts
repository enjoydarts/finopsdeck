export const posthogConnectionGuide = {
  url:'https://posthog.com/docs/api/personal-api-keys',
  steps:[
    ['open','PostHog → Help → Support'],
    ['choose','Request organization billing API beta access (organization-billing-api)'],
    ['open','Settings → Organization'],
    ['copy','Organization ID (UUID)','organizationUuid'],
    ['copy','PostHog Cloud region (us for us.posthog.com, eu for eu.posthog.com)','region'],
    ['open','Settings → Account → Personal API keys'],
    ['choose','Create a personal API key as a user with full billing access'],
    ['assign','Billing → Read (billing:read) → Select the whole organization'],
    ['copy','Personal API key','apiKey']
  ]
} as const
