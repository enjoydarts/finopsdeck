import assert from 'node:assert/strict'
import test from 'node:test'
import {discoverConnectionCapabilities,findProviderContract,findProviderDashboard,providerCatalog,providerLocales,providerText} from '../src/public.ts'
import {providerHistoryCadence,providerHistoryFloor,syncProviderPage} from '../src/index.ts'
import {counterDelta,validateMetricObservation} from '../../plugin-sdk/src/metric-definitions.ts'
import {mapProviderQuotaWindows} from '../src/quota-mapping.ts'
import type {ProviderObservation} from '../../plugin-sdk/src/types.ts'

test('reported cost forecasts use only the primary daily account total',()=>{
  for(const [provider,metricId] of [['oci','oci.daily_cost'],['openai','openai.daily_cost'],['moonshot','moonshot.daily_billed_fee']]){
    const forecastMetrics=findProviderContract(provider)!.metrics.filter(metric=>metric.capabilities.forecast)
    assert.deepEqual(forecastMetrics.map(metric=>[metric.key,metric.scope,metric.grain]),[[metricId,'account','daily']])
  }
})

test('GetBlock, Compute Network and Tavily distinguish payable amounts, balances and plan quotes',()=>{
  for(const id of ['compute_network','getblock','tavily']){
    const contract=findProviderContract(id)!
    assert.equal(contract.verification,'experimental')
    assert.deepEqual(contract.verificationEvidence,[])
    assert.equal(contract.verificationByCapability.billing,id==='tavily'?'experimental':'planned')
    assert.equal(contract.verificationByCapability.nativeFocus,'planned')
    assert.equal(contract.verificationByCapability.pricing,id==='tavily'?'planned':'experimental')
    assert.equal(providerHistoryCadence(id),id==='tavily'?'day':undefined)
  }
  const price:ProviderObservation={metricId:'compute_network.model_input_price_per_million_tokens',resourceId:'model/sample',
    kind:'gauge',unit:'money_per_unit',currency:'USD',value:'0.15',observedAt:'2026-12-01T00:00:00Z',
    source:'api',quality:'actual',coverage:'resource',completeness:'complete'}
  const model=discoverConnectionCapabilities('compute_network',{observations:[price]})
  assert.deepEqual([model.pricing,model.billing,model.usage],['supported','unknown','unknown'])
  const quoted=discoverConnectionCapabilities('getblock',{observations:[{...price,metricId:'getblock.plan_renewal_quote',resourceId:'offer/sample/1m'}]})
  assert.deepEqual([quoted.pricing,quoted.billing],['supported','unknown'])
  const configuration:ProviderObservation={...price,metricId:'getblock.has_plan',resourceId:'account',coverage:'account',
    unit:'count',currency:undefined,value:'0'}
  const stock:ProviderObservation={...configuration,metricId:'getblock.compute_units_remaining',unit:'units'}
  const balances=discoverConnectionCapabilities('getblock',{observations:[configuration,stock]})
  assert.deepEqual([balances.balance,balances.usage,balances.billing],['supported','unknown','unknown'])

  const usage:ProviderObservation={...price,metricId:'getblock.webhook_addresses_used',resourceId:'account',coverage:'account',
    unit:'count',currency:undefined,value:'0',quotaLimitKind:'unlimited'}
  const [window]=mapProviderQuotaWindows('getblock','fixture',[usage])
  assert.deepEqual([window?.used,window?.limit,window?.limitKind],['0',null,'unlimited'])
  const key={...usage,metricId:'tavily.key_used',resourceId:'key/'+'a'.repeat(64),coverage:'resource' as const,unit:'credits' as const}
  assert.deepEqual(mapProviderQuotaWindows('tavily','fixture',[key]).map(row=>[row.used,row.limit,row.resetAt]),[['0',null,null]])
})

test('Serpex rolling observations and throttle evidence cannot establish dated history or billing',()=>{
  const contract=findProviderContract('serpex')!
  assert.equal(contract.verification,'experimental')
  assert.deepEqual(contract.verificationEvidence,[])
  assert.equal(contract.verificationByCapability.usage,'experimental')
  assert.equal(contract.verificationByCapability.quotas,'experimental')
  for(const capability of ['billing','nativeFocus','historicalUsage','pricing'] as const){
    assert.equal(contract.verificationByCapability[capability],'planned')
    assert.equal(contract.capabilities[capability],'unsupported')
  }
  assert.equal(providerHistoryCadence('serpex'),undefined)
  const remaining:ProviderObservation={metricId:'serpex.requests_per_second_remaining',resourceId:'account',kind:'gauge',unit:'requests',
    value:'0',observedAt:'2026-12-01T00:00:00Z',source:'api',quality:'actual',coverage:'account',completeness:'complete'}
  const report=discoverConnectionCapabilities('serpex',{observations:[remaining]})
  assert.deepEqual([report.quotas,report.usage,report.billing],['supported','unknown','unknown'])
  assert.deepEqual(mapProviderQuotaWindows('serpex','fixture',[remaining]),[])
})

test('Firecrawl, SearchApi and SerpApi separate history, reported limits and prices from charges',()=>{
  for (const id of ['firecrawl','searchapi','serpapi']) {
    const contract=findProviderContract(id)!
    assert.equal(contract.verification,'experimental')
    assert.deepEqual(contract.verificationEvidence,[])
    assert.equal(contract.verificationByCapability.billing,'planned')
    assert.equal(contract.verificationByCapability.nativeFocus,'planned')
    assert.equal(contract.verificationByCapability.historicalUsage,id==='serpapi'?'planned':'experimental')
    assert.equal(contract.verificationByCapability.pricing,id==='serpapi'?'experimental':'planned')
    assert.equal(providerHistoryCadence(id),id==='serpapi'?undefined:'day')
    assert.equal(contract.authMethods.includes('oauth_authorization_code'),id==='firecrawl')
  }
  const active:ProviderObservation={metricId:'firecrawl.concurrent_jobs',resourceId:'account',kind:'gauge',unit:'count',
    value:'0',observedAt:'2026-12-01T00:00:00Z',source:'api',quality:'actual',coverage:'account',completeness:'complete'}
  const limit:ProviderObservation={...active,metricId:'firecrawl.concurrency_limit',kind:'limit',value:'4'}
  assert.deepEqual(mapProviderQuotaWindows('firecrawl','fixture',[active,limit]).map(row=>
    [row.used,row.limit,row.windowType,row.resetAt]),[['0','4','instant',null]])
  const quote:ProviderObservation={...active,metricId:'serpapi.plan_price',unit:'money',currency:'USD',value:'25'}
  const priced=discoverConnectionCapabilities('serpapi',{observations:[quote]})
  assert.deepEqual([priced.pricing,priced.usage,priced.billing],['supported','unknown','unknown'])
  const hourly:ProviderObservation={...active,metricId:'searchapi.hourly_searches',unit:'requests'}
  const quota:ProviderObservation={...hourly,metricId:'searchapi.hourly_limit',kind:'limit',value:'100'}
  assert.deepEqual(mapProviderQuotaWindows('searchapi','fixture',[hourly,quota]).map(row=>
    [row.used,row.limit,row.windowStart,row.resetAt]),[['0','100',null,null]])
})

test('scraping account reports separate measured quotas and inventories from billing',()=>{
  for (const id of ['scraperapi','scrapingant','scrapingbee']) {
    const contract = findProviderContract(id)!
    assert.equal(contract.verification,'experimental')
    assert.deepEqual(contract.verificationEvidence,[])
    assert.equal(providerHistoryCadence(id),undefined)
    for (const key of ['billing','historicalUsage','nativeFocus','pricing'] as const) {
      assert.equal(contract.capabilities[key],'unsupported')
      assert.equal(contract.verificationByCapability[key],'planned')
    }
    assert.equal(contract.authMethods.includes('oauth_authorization_code'),id==='scrapingbee')
    assert.equal(contract.verificationByCapability.quotas,'experimental')
  }
  const base:ProviderObservation={metricId:'scrapingbee.credits_used',resourceId:'account',kind:'gauge',unit:'credits',
    value:'0',observedAt:'2026-12-01T00:00:00Z',source:'api',quality:'actual',coverage:'account',completeness:'complete'}
  const limit:ProviderObservation={...base,metricId:'scrapingbee.credit_limit',kind:'limit',value:'500'}
  assert.deepEqual(mapProviderQuotaWindows('scrapingbee','fixture',[base,limit]).map(row=>
    [row.used,row.limit,row.windowType,row.windowStart,row.resetAt]),[['0','500','billing',null,null]])
  assert.deepEqual(mapProviderQuotaWindows('scrapingbee','fixture',[
    base,{...limit,observedAt:'2026-12-01T00:00:01Z'}
  ]),[])
  const plan:ProviderObservation={...base,metricId:'scraperapi.plan_selected',resourceId:'plan/hobby',coverage:'resource',
    value:'1',unit:'count'}
  const result=discoverConnectionCapabilities('scraperapi',{observations:[plan],sources:[
    {id:'scraperapi-account',status:'available'},{id:'scraperapi-projects',status:'unavailable',error:'unauthorized'}
  ]})
  assert.deepEqual([result.resources,result.usage,result.billing],['permission_required','unknown','unknown'])
  const bee=discoverConnectionCapabilities('scrapingbee',{observations:[base,limit]})
  assert.deepEqual([bee.usage,bee.quotas,bee.balance,bee.billing],['supported','supported','unknown','unknown'])
})

test('workspace provider contracts distinguish catalog price and credit counters from official cost',()=>{
  for(const id of ['bannerbear','bitly','pdfshift']){
    const contract=findProviderContract(id)!
    assert.equal(contract.verification,'experimental')
    assert.deepEqual(contract.verificationEvidence,[])
    assert.equal(contract.verificationByCapability.billing,'planned')
    assert.equal(contract.verificationByCapability.nativeFocus,'planned')
    assert.equal(contract.verificationByCapability.historicalUsage,id==='bannerbear'?'planned':'experimental')
    assert.equal(contract.authMethods.includes('oauth_authorization_code'),id==='bitly')
  }
  const price:ProviderObservation={metricId:'pdfshift.catalog_period_price',resourceId:'plan/monthly/boost',kind:'gauge',
    unit:'money',currency:'USD',value:'24',observedAt:'2026-12-01T00:00:00Z',source:'api',quality:'actual',coverage:'resource',completeness:'complete'}
  const capabilities=discoverConnectionCapabilities('pdfshift',{observations:[price]})
  assert.deepEqual([capabilities.pricing,capabilities.billing,capabilities.balance],['supported','unknown','unknown'])
  const used:ProviderObservation={...price,metricId:'bannerbear.ai_used_credits',resourceId:'account',unit:'credits',
    currency:undefined,value:'0.25',coverage:'account'}
  const limit:ProviderObservation={...used,metricId:'bannerbear.ai_credit_limit',kind:'limit',value:'25'}
  const [quota]=mapProviderQuotaWindows('bannerbear','connection',[used,limit])
  assert.deepEqual([quota?.used,quota?.limit,quota?.resetAt,quota?.timezone],['0.25','25',null,null])
  const unrelated={...limit,metricId:'bannerbear.credit_limit'}
  assert.deepEqual(mapProviderQuotaWindows('bannerbear','connection',[used,unrelated]),[])
})

test('operational provider contracts protect financial capabilities and handle native unlimited seats',()=>{
  for(const id of ['browserstack','saucelabs','pagerduty']){
    const contract=findProviderContract(id)!
    assert.equal(contract.verification,'experimental')
    assert.deepEqual(contract.verificationEvidence,[])
    assert.equal(contract.verificationByCapability.usage,'experimental')
    assert.equal(contract.verificationByCapability.quotas,'experimental')
    assert.equal(contract.verificationByCapability.historicalUsage,id==='browserstack'?'planned':'experimental')
    assert.equal(contract.authMethods.includes('oauth_authorization_code'),id==='pagerduty')
    for(const key of ['billing','balance','pricing','nativeFocus'] as const){
      assert.equal(contract.capabilities[key],'unsupported')
      assert.equal(contract.verificationByCapability[key],'planned')
    }
    assert.ok(contract.metrics.every(metric=>metric.unit!=='money'))
  }
  const allocated:ProviderObservation={metricId:'pagerduty.allocated_seats',resourceId:'license/PFIXTURE',kind:'gauge',
    unit:'count',value:'0',observedAt:'2026-12-01T00:00:00Z',source:'api',quality:'actual',coverage:'resource',completeness:'complete'}
  const capacity={...allocated,metricId:'pagerduty.seat_capacity',kind:'limit' as const,value:'8'}
  const unlimited={...allocated,quotaLimitKind:'unlimited' as const}
  assert.equal(discoverConnectionCapabilities('pagerduty',{observations:[unlimited]}).quotas,'supported')
  const views=(points:ProviderObservation[])=>mapProviderQuotaWindows('pagerduty','connection',points)
    .map(row=>[row.scopeId,row.used,row.limit,row.limitKind])
  assert.deepEqual(views([allocated,capacity]),[['license/PFIXTURE','0','8','finite']])
  assert.deepEqual(views([unlimited]),[['license/PFIXTURE','0',null,'unlimited']])
  assert.deepEqual(views([allocated,{...capacity,resourceId:'license/OTHER'}]),[])
  assert.deepEqual(views([allocated,{...capacity,observedAt:'2026-12-01T00:01:00Z'}]),[])
})

test('SaaS provider contracts keep credits and metered usage independent from actual charges',()=>{
  for(const id of ['algolia','segment','sumologic']){
    const c=findProviderContract(id)!
    assert.equal(c.verification,'experimental')
    assert.deepEqual(c.verificationEvidence,[])
    assert.equal(c.verificationByCapability.resources,'experimental')
    assert.equal(c.verificationByCapability.billing,'planned')
    assert.equal(c.verificationByCapability.nativeFocus,'planned')
    assert.equal(c.authMethods.includes('oauth_authorization_code'),id==='sumologic')
  }
  const segment=findProviderContract('segment')!
  assert.equal(segment.metrics.find(metric=>metric.key==='segment.monthly_tracked_users')?.aggregation,'last')
  assert.equal(segment.metrics.find(metric=>metric.key==='segment.daily_valid_events')?.aggregation,'sum')
  const empty=discoverConnectionCapabilities('algolia',{observations:[],sources:[
    {id:'algolia-application-usage',status:'no_data'},{id:'algolia-index-inventory',status:'unavailable',error:'unauthorized'}
  ]},'history')
  assert.deepEqual([empty.usage,empty.historicalUsage,empty.resources,empty.billing],['supported','supported','permission_required','unknown'])
})

test('Sumo quota windows pair only matching snapshots and use native remaining slot measurements',()=>{
  const at='2026-12-01T00:12:00.000Z'
  const limit:ProviderObservation={metricId:'sumologic.resource_quota',resourceId:'quota/fields',kind:'limit',unit:'count',value:'10',
    observedAt:at,source:'api',quality:'actual',coverage:'resource',completeness:'complete'}
  const remaining={...limit,kind:'gauge' as const,metricId:'sumologic.resource_quota_remaining',value:'0'}
  const rows=mapProviderQuotaWindows('sumologic','local',[remaining,limit])
  assert.deepEqual(rows.map(({used,limit,windowType,windowStart,resetAt,scopeId})=>[used,limit,windowType,windowStart,resetAt,scopeId]),
    [['10','10','instant',null,null,'quota/fields']])
  assert.deepEqual(mapProviderQuotaWindows('sumologic','local',[{...remaining,resourceId:'quota/partitions'},limit]),[])
  assert.deepEqual(mapProviderQuotaWindows('sumologic','local',[{...remaining,observedAt:'2026-12-01T01:00:00.000Z'},limit]),[])
  assert.deepEqual(mapProviderQuotaWindows('sumologic','local',[{...remaining,value:'11'},limit]),[])
})

test('audited AI provider capabilities distinguish inventory from measured usage and funds from charges',()=>{
  for (const id of ['deepseek','moonshot','siliconflow']) {
    const contract=findProviderContract(id)!
    assert.equal(contract.verification,'experimental')
    assert.deepEqual(contract.verificationEvidence,[])
    assert.equal(contract.verificationByCapability.resources,'experimental')
    assert.equal(contract.verificationByCapability.nativeFocus,'planned')
    assert.equal(contract.verificationByCapability.pricing,'planned')
    assert.equal(providerHistoryCadence(id),id==='moonshot'?'day':undefined)
  }
  const models=(id:string)=>discoverConnectionCapabilities(id,{observations:[],sources:[{
    id:id==='deepseek'?'deepseek-models':'siliconflow-international-models',status:'available'
  }]})
  assert.deepEqual([models('deepseek').resources,models('deepseek').usage,models('siliconflow').resources,models('siliconflow').usage],
    ['supported','unknown','supported','unknown'])
  const empty=discoverConnectionCapabilities('moonshot',{observations:[],sources:[
    {id:'moonshot-admin-daily-bills',status:'no_data'},{id:'moonshot-admin-usage',status:'no_data'},
    {id:'moonshot-admin-account',status:'unavailable',error:'unauthorized'}
  ]},'history')
  assert.deepEqual([empty.billing,empty.usage,empty.historicalUsage,empty.balance],['unknown','unknown','supported','permission_required'])
})

test('email provider capabilities expose evidence by source without upgrading billable quantities to costs',()=>{
  for(const id of ['mailgun','mailersend','mailjet']) {
    const contract=findProviderContract(id)!
    assert.equal(contract.verification,'experimental')
    assert.equal(providerHistoryCadence(id),'day')
    assert.equal(contract.verificationByCapability.historicalUsage,'experimental')
    for(const capability of ['billing','balance','pricing','nativeFocus'] as const) {
      assert.equal(contract.capabilities[capability],'unsupported')
      assert.equal(contract.verificationByCapability[capability],'planned')
    }
    assert.ok(contract.metrics.every(metric=>metric.unit!=='money'))
  }
  assert.equal(providerHistoryFloor('mailjet',Date.parse('2026-03-31T00:00:00Z')),'2025-02-28')
  assert.equal(providerHistoryFloor('mailersend',Date.parse('2026-11-30T12:00:00Z')),'2026-06-01')
  const mailgun=discoverConnectionCapabilities('mailgun',{observations:[],sources:[
    {id:'mailgun-us-custom-cap',status:'no_data'},{id:'mailgun-eu-custom-cap',status:'unavailable',error:'unauthorized'},
    {id:'mailgun-us-event-1',status:'no_data'}
  ]},'history')
  assert.deepEqual([mailgun.usage,mailgun.quotas,mailgun.historicalUsage,mailgun.billing],['supported','permission_required','supported','unknown'])
  const mailersend=discoverConnectionCapabilities('mailersend',{observations:[],sources:[
    {id:'mailersend-domains',status:'unavailable',error:'unauthorized'},{id:'domain/sample/mailersend-domain-analytics',status:'available'}
  ]},'history')
  assert.deepEqual([mailersend.usage,mailersend.resources,mailersend.historicalUsage],['supported','permission_required','supported'])
})

test('Mailjet campaign metrics are current resource observations with separate history and billing evidence',()=>{
  const contract=findProviderContract('mailjet')!
  assert.equal(contract.verificationByCapability.resources,'experimental')
  const dashboard=findProviderDashboard('mailjet')!
  const resources=dashboard.sections.find(({id})=>id==='resources')!
  const campaigns=contract.metrics.filter(({key})=>key.startsWith('mailjet.campaign_messages_')||key==='mailjet.sent_campaigns_count')
  assert.equal(campaigns.length,5)
  for(const {key,scope,grain,capabilities,sourceDocsUrl} of campaigns){
    assert.deepEqual([scope,grain,capabilities.history,capabilities.forecast],['resource','instant',false,false])
    assert.match(sourceDocsUrl??'',/get_v3_campaignoverview$/)
    assert.ok(resources.metrics.some(metric=>metric.id===key))
  }
  const evidence=discoverConnectionCapabilities('mailjet',{observations:[],sources:[
    {id:'mailjet-sent-campaigns-count',status:'available'},
    {id:'mailjet-sent-campaign-activity',status:'no_data'}
  ]})
  assert.deepEqual([evidence.usage,evidence.resources,evidence.historicalUsage,evidence.quotas,evidence.billing],
    ['supported','supported','unknown','unknown','unknown'])
})

test('Sentry Stats API rate samples cannot establish ingestion, resource inventory, history or product quotas',()=>{
  const contract=findProviderContract('sentry')!
  const dashboard=findProviderDashboard('sentry')!
  const rateMetrics=contract.metrics.filter(({key})=>key.startsWith('sentry.api_stats_'))
  assert.equal(rateMetrics.length,4)
  for(const {key,scope,grain,capabilities,sourceDocsUrl} of rateMetrics){
    assert.deepEqual([scope,grain,capabilities.history,capabilities.forecast],['resource','instant',false,false])
    assert.equal(sourceDocsUrl,'https://docs.sentry.io/api/ratelimits/')
    assert.equal(dashboard.sections.find(({id})=>id==='resources')?.metrics.find(({id})=>id===key)?.chart,'point')
  }
  const sample:ProviderObservation={metricId:'sentry.api_stats_requests_remaining',kind:'gauge',unit:'requests',
    value:'0',resourceId:'organization/example/accessible-projects',coverage:'resource',source:'api',quality:'actual',
    observedAt:'2026-12-04T00:00:00Z',resetAt:'2026-12-04T00:01:00Z'}
  const evidence=discoverConnectionCapabilities('sentry',{observations:[sample],sources:[{id:'sentry-api-stats-rate',status:'available'}]})
  assert.deepEqual([evidence.usage,evidence.resources,evidence.historicalUsage,evidence.quotas,evidence.billing],
    ['unknown','unknown','unknown','unknown','unknown'])
})

test('CircleCI, GitLab and Sentry retain separate source outcomes and planned financial axes', () => {
  for (const provider of ['circleci','gitlab','sentry']) {
    const contract = findProviderContract(provider)!
    assert.equal(contract.verification,'experimental')
    assert.equal(contract.capabilities.resources,'supported')
    assert.equal(contract.verificationByCapability.usage,'experimental')
    for (const feature of ['billing','balance','pricing','nativeFocus'] as const) {
      assert.equal(contract.capabilities[feature],'unsupported')
      assert.equal(contract.verificationByCapability[feature],'planned')
    }
  }
  assert.equal(providerHistoryCadence('circleci'),undefined)
  assert.equal(providerHistoryCadence('gitlab'),'month')
  assert.equal(providerHistoryCadence('sentry'),'day')
  const sentry = discoverConnectionCapabilities('sentry',{observations:[],sources:[
    {id:'sentry-inventory',status:'unavailable',error:'unauthorized'},
    {id:'organization/example/accessible-projects/sentry-event-count',status:'no_data'}
  ]},'history')
  assert.deepEqual([sentry.usage,sentry.resources,sentry.historicalUsage],['supported','permission_required','supported'])
  const gitlab = discoverConnectionCapabilities('gitlab',{observations:[],sources:[
    {id:'gitlab-namespaces',status:'available'},
    {id:'namespace/42/gitlab-namespace-storage',status:'unavailable',error:'unauthorized'},
    {id:'namespace/42/gitlab-monthly-compute',status:'no_data'}
  ]},'history')
  assert.deepEqual([gitlab.usage,gitlab.quotas,gitlab.resources,gitlab.historicalUsage],
    ['supported','permission_required','supported','supported'])
})

test('AI metering and provider billing report contracts preserve source meanings', () => {
  const definition = (id:string) => findProviderContract(id.split('.')[0]!)?.metrics.find(metric=>metric.key===id)
  const github = definition('github.daily_metered_cost')
  assert.deepEqual([github?.grain,github?.scope,github?.aggregation],['daily','account','sum'])
  assert.match(github?.sourceDocsUrl ?? '', /#get-billing-usage-summary-for-an-organization$/)
  const digitalOcean = definition('digitalocean.month_to_date_usage')
  assert.deepEqual([digitalOcean?.grain,digitalOcean?.scope,digitalOcean?.aggregation],['monthly','account','last'])
  assert.match(digitalOcean?.sourceDocsUrl ?? '', /#balance_get$/)
  assert.match(definition('openrouter.daily_inference_cost')?.sourceDocsUrl ?? '', /get-user-activity-grouped-by-endpoint$/)

  const org = discoverConnectionCapabilities('github',{observations:[],sources:[{id:'usage_summary',status:'no_data'}]})
  assert.equal(org.billing,'supported')
  assert.equal(org.historicalUsage,'supported')
  const scope = discoverConnectionCapabilities('openrouter',{observations:[],sources:[
    {id:'credits',status:'unavailable',error:'unauthorized'},{id:'activity',status:'unavailable',error:'unauthorized'}
  ]})
  assert.equal(scope.balance,'permission_required')
  assert.equal(scope.billing,'permission_required')
  const credits = discoverConnectionCapabilities('openrouter',{observations:[{
    metricId:'openrouter.credits_used',kind:'counter',unit:'money',value:'1',currency:'USD',resourceId:'account',
    source:'api',quality:'actual',coverage:'account',completeness:'complete',observedAt:'2026-11-30T00:00:00.000Z'
  }],sources:[{id:'credits',status:'available'},{id:'activity',status:'unavailable',error:'unauthorized'}]})
  assert.equal(credits.balance,'supported')
  assert.equal(credits.usage,'permission_required')
  const prepay = discoverConnectionCapabilities('digitalocean',{observations:[],sources:[{id:'/v2/customers/my/prepayment_config',status:'no_data'}]})
  assert.equal(prepay.quotas,'unknown')
})

test('organization billing metrics link to their actual upstream report', () => {
  const source = (key:string) => findProviderContract(key.split('.')[0]!)?.metrics.find(metric=>metric.key===key)?.sourceDocsUrl
  assert.match(source('aiven.invoice_total') ?? '', /#operation\/OrganizationBillingInvoiceList$/)
  assert.match(source('aiven.invoice_service_cost') ?? '', /#operation\/OrganizationBillingInvoiceLinesList$/)
  assert.match(source('aiven.marketplace_project_cost') ?? '', /#operation\/BillingGroupFeeBreakdownAggregate$/)
  assert.match(source('clickhouse_cloud.daily_usage_cost') ?? '', /\/get-organization-usage-costs$/)
  assert.match(source('clickhouse_cloud.daily_inference_tokens') ?? '', /\/inference-usage-cost-get$/)
  assert.match(source('clickhouse_cloud.credit_balance_remaining') ?? '', /\/credit-balances-get$/)
  assert.match(source('elastic_cloud.paid_invoice_total') ?? '', /\/operation-gethistoryv1$/)
  assert.match(source('elastic_cloud.daily_sku_consumption') ?? '', /\/operation-getcostsbyinstancesv2$/)
  assert.match(source('elastic_cloud.prepaid_balance') ?? '', /\/credits\/agent\/stream\/cel\.yml\.hbs$/)
})

test('organization billing capabilities reflect successful empty and independently denied sources', () => {
  const aiven = discoverConnectionCapabilities('aiven',{observations:[],sources:[{id:'invoices',status:'no_data'}]})
  assert.equal(aiven.billing,'supported')
  assert.equal(aiven.historicalUsage,'supported')
  const clickhouse = discoverConnectionCapabilities('clickhouse_cloud',{observations:[],sources:[
    {id:'usage_cost',status:'no_data'},{id:'credit_balances',status:'unavailable',error:'unauthorized'}
  ]},'history')
  assert.equal(clickhouse.usage,'supported')
  assert.equal(clickhouse.historicalUsage,'supported')
  assert.equal(clickhouse.balance,'permission_required')
  const elastic = discoverConnectionCapabilities('elastic_cloud',{observations:[],sources:[
    {id:'consumption',status:'no_data'},{id:'prepaid_credits',status:'no_data'}
  ]})
  assert.equal(elastic.usage,'supported')
  assert.equal(elastic.historicalUsage,'supported')
  assert.equal(elastic.balance,'unknown')
  const blocked = discoverConnectionCapabilities('elastic_cloud',{observations:[],sources:[
    {id:'billing_access',status:'unavailable',error:'unauthorized'}
  ]})
  assert.equal(blocked.resources,'permission_required')
})

test('catalog contract covers each registered metric and uses its translated label', () => {
  assert.ok(providerCatalog.filter(provider => !provider.synthetic).length >= 100);
  for (const provider of providerCatalog) {
    const contract = findProviderContract(provider.id)!
    const hasLiveEvidence = ['cloudflare','neon','openai','upstash'].includes(provider.id)
    assert.equal(contract.verification,hasLiveEvidence ? 'beta' : 'experimental')
    assert.equal(Boolean(contract.verificationEvidence.length),hasLiveEvidence)
    for (const evidence of contract.verificationEvidence) {
      assert.equal(contract.capabilities[evidence.feature],'supported')
      assert.equal(contract.verificationByCapability[evidence.feature],'beta')
    }
    if (!hasLiveEvidence) {
      assert.ok(Object.values(contract.verificationByCapability).every(level => level === 'experimental' || level === 'planned'))
    }
    assert.equal(contract.capabilities.historicalUsage === 'supported',Boolean(providerHistoryCadence(provider.id)))
    assert.deepEqual(contract.metrics.map(metric => metric.key),provider.metrics.map(metric => metric.id))
    for (const metric of contract.metrics) {
      for (const locale of providerLocales) assert.notEqual(providerText(locale,provider.id,metric.labelKey),metric.key)
    }
  }
  const metric = (id: string) => findProviderContract(id.split('.')[0]!)!.metrics.find(def => def.key === id)!
  assert.equal(metric('supabase.filesystem_used_bytes').scope,'project')
  assert.equal(metric('qdrant.cluster_ram_bytes').scope,'resource')
  assert.equal(metric('qdrant.monthly_metered_cost').scope,'account')
  assert.equal(metric('cloudflare.d1_storage').aggregation,'last')
  assert.equal(metric('cloudflare.d1_storage').scope,'resource')
  assert.equal(metric('openrouter.credits_purchased').semantic,'cumulative')
  assert.equal(metric('openrouter.daily_requests').capabilities.history,true)
  assert.equal(metric('upstash.monthly_storage_bytes').aggregation,'last')
  assert.equal(metric('upstash.daily_commands').aggregation,'last')
  assert.equal(findProviderContract('upstash')?.verificationByCapability.historicalUsage,'beta')
  assert.equal(findProviderContract('upstash')?.verificationByCapability.billing,'beta')
  assert.deepEqual(findProviderContract('openai')?.verificationByCapability,
    {billing:'beta',usage:'beta',quotas:'beta',historicalUsage:'beta'})
  assert.deepEqual(findProviderContract('neon')?.verificationByCapability,
    {usage:'beta',resources:'beta',quotas:'beta',historicalUsage:'experimental',billing:'planned'})
  assert.equal(discoverConnectionCapabilities('neon',{observations:[],sources:[
    {id:'consumption',status:'unavailable',restriction:'plan_required'}
  ]}).historicalUsage,'plan_required')
  assert.deepEqual(findProviderContract('vast_ai')?.verificationByCapability,{balance:'experimental',billing:'planned'})
})

test('empty successful inventory and billing denial produce independent connection capabilities', () => {
  const caps = discoverConnectionCapabilities('cloudflare',{observations:[],sources:[
    {id:'inventory',status:'no_data'},{id:'billing',status:'unavailable',error:'unauthorized'}
  ]})
  assert.equal(caps.resources,'supported')
  assert.equal(caps.billing,'permission_required')
  assert.equal(caps.quotas,'unknown')
  assert.equal(caps.usage,'unknown')
})

test('validate observation shape and preserve signed corrections and precision', () => {
  const observation = {connectionId:'abc',scopeId:'account',dimensions:{},metricKey:'openrouter.daily_inference_cost',
    kind:'numeric',value:'-0.002',observedAt:'2026-11-30T00:00:00Z',quality:'actual',windowStart:null,windowEnd:null}
  const def = findProviderContract('openrouter')!.metrics.find(metric => metric.key === observation.metricKey)!
  assert.doesNotThrow(() => validateMetricObservation(def,observation))
  assert.throws(() => validateMetricObservation(def,{...observation,value:NaN}))
  assert.throws(() => validateMetricObservation(def,{...observation,value:'pending',kind:'status'}))
  assert.throws(() => validateMetricObservation(def,{...observation,windowStart:'bad'}))
  assert.equal(counterDelta('999999999999999999.1','999999999999999999.123'),'0.023')
  assert.equal(counterDelta('52','2'),null)
})

test('sync dispatch preserves offline fixture results and cancellation', async () => {
  const request = {kind:'snapshot',observedAt:'2026-11-30T00:00:00Z'} as const
  assert.equal((await syncProviderPage('fixture',{},request)).observations[0]?.value,'42.5')
  await assert.rejects(syncProviderPage('fixture',{}, {...request,signal:AbortSignal.abort()}),{name:'AbortError'})
})

test('communication inventory and allowances do not prove inaccessible usage or currency billing',()=>{
  for(const [id,metricId,source,signal] of [
    ['bulksms','daily_messages_remaining','bulksms-message-counts','quotas'],
    ['mailtrap','accessible_accounts','account/42/mailtrap-sending-stats','resources'],
    ['sendgrid','visible_subusers','sendgrid-stats','resources']
  ] as const){
    const contract=findProviderContract(id)!
    assert.equal(contract.verification,'experimental')
    assert.equal(contract.verificationByCapability.billing,'planned')
    assert.equal(contract.verificationByCapability.nativeFocus,'planned')
    assert.equal(providerHistoryCadence(id),'day')
    const report=discoverConnectionCapabilities(id,{
      observations:[{metricId:id+'.'+metricId,resourceId:'account',kind:'gauge',unit:'count',
        value:'0',observedAt:'2026-11-01T00:00:00.000Z',source:'api',quality:'actual',coverage:'account',completeness:'complete'}],
      sources:[{id:source,status:'unavailable',error:'unauthorized'}]
    })
    assert.equal(report.usage,'permission_required')
    assert.equal(report[signal],'supported')
    assert.equal(report.billing,'unknown')
  }
})
