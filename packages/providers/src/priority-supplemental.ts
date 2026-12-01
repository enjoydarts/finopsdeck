import {railwayReports} from '../railway/adapter.ts'
import { mistralReports } from '../mistral/adapter.ts'
import {betterstackOverview,betterstackPricing,betterstackDetails} from '../betterstack/adapter.ts'
import { anthropicUsage, openaiSpendLimit, openaiUsage } from './report-adapters.ts'
import { openaiSpendAlerts } from './budget-reports.ts'
import { digitalOceanBillingReports } from './digitalocean-billing.ts'
import { openaiUsageFields } from './priority-metrics.ts'
import { scalewayBillingReports } from '../scaleway/billing.ts'
import { githubBudgetsAdapter, githubUsageSummaryAdapter } from '../github/billing.ts'
import type { SupplementalAdapter } from './collectors.ts'

export const prioritySupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['openai',[{path:'/v1/organization/spend_limit',auth:'bearer',decode:openaiSpendLimit},{path:'/v1/organization/spend_alerts?limit=100',auth:'bearer',decode:openaiSpendAlerts},...Object.keys(openaiUsageFields).map(openaiUsage)]],
  ['anthropic',[{path:'/v1/organizations/analytics/usage?limit=1',auth:'anthropic',window:'previous_utc_day_iso',history:'day',decode:anthropicUsage}]],
  ['github',[githubUsageSummaryAdapter,githubBudgetsAdapter]],
  ['betterstack',[betterstackOverview,betterstackPricing,betterstackDetails]],
  ['digitalocean',digitalOceanBillingReports],
  ['scaleway',scalewayBillingReports],
  ['railway',railwayReports],
  ['mistral',mistralReports]
])
