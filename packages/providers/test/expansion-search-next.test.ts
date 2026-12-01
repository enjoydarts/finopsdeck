import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {collectProviderHistory, collectProviderPage, findProvider} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const now = '2026-11-24T12:00:00.000Z'
const key = {apiKey:'sample-search-key'}
type Fixture = Readonly<Record<string,unknown>>

function mock(host:string,routes:Fixture):typeof fetch {
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://' + host)
    assert.equal(init?.redirect,'manual')
    const headers = new Headers(init?.headers)
    const queryKey = host === 'api.scrapingant.com' ? 'x-api-key' : ['serpapi.com','api.scraperapi.com','aiparser.scraperapi.com','datapipeline.scraperapi.com'].includes(host) ? 'api_key' : undefined
    if (queryKey) {
      assert.equal(url.searchParams.get(queryKey),key.apiKey)
      assert.equal(headers.has('authorization'),false)
      url.searchParams.delete(queryKey)
    } else if (host === 'api.dataforseo.com') {
      assert.equal(headers.get('authorization'),'Basic ' + btoa('fixture-login:' + key.apiKey))
    } else assert.equal(headers.get('authorization'),'Bearer ' + key.apiKey)
    assert.equal(init?.method,'GET')
    assert.equal(init?.body,undefined)
    const path = url.pathname + url.search
    assert.ok(Object.hasOwn(routes,path),path)
    return Response.json(routes[path])
  }
}

test('Apify selects the exact daily row inside the queried billing cycle',async () => {
  const cycle = {startAt:'2026-11-05T00:00:00Z',endAt:'2026-12-04T23:59:59.999Z'}
  const data = {usageCycle:cycle,dailyServiceUsages:[{date:'2026-11-23T00:00:00Z',totalUsageCreditsUsd:'0.12234566789123',
    serviceUsage:{DATA_STORAGE_GBYTE_HOURS:{quantity:30,amountAfterVolumeDiscountUsd:'0.12234566789123'}}}]}
  const page = await collectProviderPage('apify',key,now,undefined,mock('api.apify.com',{
    '/v2/users/me':{data:{id:'fixture'}},
    '/v2/users/me/limits':{data:{monthlyUsageCycle:cycle,limits:{maxMonthlyUsageUsd:50,maxActorCount:15},current:{monthlyUsageUsd:'4.23',actorCount:2}}},
    '/v2/users/me/usage/monthly?date=2026-11-23':{data}
  }))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(p=>[p.metricId,p.value]),[
    ['apify.monthly_usage_cost','4.23'],['apify.monthly_usage_limit','50'],['apify.actors_used','2'],
    ['apify.actors_limit','15'],['apify.daily_usage_cost','0.12234566789123'],['apify.daily_service_quantity','30'],['apify.daily_service_cost','0.12234566789123']
  ])
  assert.equal(page.observations.at(-1)?.resourceId,'service/DATA_STORAGE_GBYTE_HOURS')
  assert.equal(page.observations[0]?.periodStart,'2026-11-05T00:00:00.000Z')
  const history = await collectProviderHistory('apify',key,'2026-11-22',now,mock('api.apify.com',{
    '/v2/users/me/usage/monthly?date=2026-11-22':{data}
  }))
  assert.deepEqual(history.observations,[])
})

test('SerpApi discards its echoed secret and keeps plan price separate from spend',async () => {
  const page = await collectProviderPage('serpapi',key,now,undefined,mock('serpapi.com',{
    '/account.json':{api_key:key.apiKey,account_email:'private@example.invalid',plan_monthly_price:25,plan_searches_left:500,
      extra_credits:12,searches_per_month:1000,this_month_usage:500,plan_renewal_date:null}
  }))
  assert.deepEqual(page.observations.map(p=>p.value),['1000','500','12','500','25'])
  assert.equal(page.observations.at(-1)?.kind,'gauge')
  assert.equal(JSON.stringify(page).includes(key.apiKey),false)
  assert.equal(JSON.stringify(page).includes('example.invalid'),false)
})

test('SearchApi distinguishes remaining searches and credits, and dates only subscription readings',async () => {
  const page = await collectProviderPage('searchapi',key,now,undefined,mock('www.searchapi.io',{
    '/api/v1/me':{account:{current_month_usage:4800,monthly_allowance:10000,remaining_credits:0,remaining_searches:5200},
      api_usage:{searches_this_hour:250,hourly_rate_limit:200000},subscription:{period_start:'2026-11-05T00:32:04Z',period_end:'2026-12-05T00:32:04Z'}},
    '/api/v1/search_analytics?bucket=daily&time_period_min=2026-11-23T00%3A00%3A00.000Z&time_period_max=2026-11-23T23%3A59%3A59.999Z':{
      search_parameters:{engine:'all',bucket:'daily',time_period_min:'2026-11-23T00:00:00Z',
        time_period_max:'2026-11-23T23:59:59.999Z'},summary:{total_searches:0},buckets:[],performance_by_engine:[]
    }
  }))
  assert.equal(page.error,undefined)
  const metrics = new Map(page.observations.map(p=>[p.metricId.split('.')[1],p]))
  assert.deepEqual([...metrics.values()].map(p=>p.value),['1','4800','10000','0','5200','250','200000','0'])
  assert.equal(metrics.get('monthly_searches')?.periodStart,'2026-11-05T00:32:04.000Z')
  assert.equal(metrics.get('remaining_credits')?.periodStart,undefined)
  assert.equal(metrics.get('searches_left')?.periodStart,undefined)
  assert.equal(metrics.get('daily_searches')?.reportedDate,'2026-11-23')
  assert.deepEqual(await mapCostRecords('searchapi','fixture',page.observations),[])
})

test('ScrapingBee reads credit and concurrency counters and keeps its published renewal separate from reset',async () => {
  const page = await collectProviderPage('scrapingbee',key,now,undefined,mock('app.scrapingbee.com',{
    '/api/v1/usage':{max_api_credit:40,used_api_credit:39,max_concurrency:5,current_concurrency:0,renewal_subscription_date:'2026-12-01T10:00:01'}
  }))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(p=>[p.metricId,p.value]),[
    ['scrapingbee.credit_limit','40'],['scrapingbee.credits_used','39'],['scrapingbee.remaining_credits','1'],
    ['scrapingbee.concurrency_limit','5'],['scrapingbee.concurrent_requests','0'],['scrapingbee.renewal_scheduled','1']
  ])
  assert.equal(page.observations.at(-1)?.resourceId,'renewal/2026-12-01T10:00:01.000Z')
  assert.ok(page.observations.every(p=>p.resetAt===undefined))
  assert.deepEqual(await mapCostRecords('scrapingbee','fixture',page.observations),[])
})

test('ScrapingAnt and ScraperAPI use the fixed account route, with their respective query parameter',async () => {
  const ant = await collectProviderPage('scrapingant',key,now,undefined,mock('api.scrapingant.com',{
    '/v2/usage':{plan_name:'Business',plan_total_credits:100000,remained_credits:96740,start_date:'2026-11-01T00:00:00',end_date:'2026-12-01T00:00:00'}
  }))
  assert.equal(ant.error,undefined)
  assert.deepEqual(ant.observations.map(p=>[p.metricId,p.value]),[
    ['scrapingant.remaining_credits','96740'],['scrapingant.credit_limit','100000'],['scrapingant.credits_used','3260'],
    ['scrapingant.plan_tier','1'],['scrapingant.subscription_period','1']
  ])
  assert.ok(ant.observations.every(p=>p.resetAt===undefined&&p.periodStart===undefined))
  assert.deepEqual(await mapCostRecords('scrapingant','fixture',ant.observations),[])
  const routes:Record<string,Fixture>={
    'api.scraperapi.com':{'/account':{requestCount:500,failedRequestCount:6,concurrentRequests:0,requestLimit:1000,
      concurrencyLimit:5,burst:0,creditsLeft:19.5,plan:'Hobby',subscriptionDate:'2026-11-01T15:00:00+02:00'}},
    'aiparser.scraperapi.com':{'/parsers':[]},'datapipeline.scraperapi.com':{'/api/projects':[]}
  }
  const scraper = await collectProviderPage('scraperapi',key,now,undefined,(input,init)=>{
    const host=new URL(String(input)).host
    assert.ok(Object.hasOwn(routes,host))
    return mock(host,routes[host]!)(input,init)
  })
  assert.equal(scraper.error,undefined)
  assert.deepEqual(scraper.observations.map(p=>[p.metricId,p.value]),[
    ['scraperapi.request_count','500'],['scraperapi.failed_requests','6'],['scraperapi.concurrent_requests','0'],
    ['scraperapi.request_limit','1000'],['scraperapi.concurrency_limit','5'],['scraperapi.burst_requests','0'],
    ['scraperapi.remaining_credits','19.5'],['scraperapi.plan_selected','1'],['scraperapi.parsers','0'],['scraperapi.projects','0']
  ])
  assert.equal(scraper.observations[0]?.periodStart,'2026-11-01T13:00:00.000Z')
  assert.ok(scraper.observations.every(p=>p.periodEnd===undefined))
  assert.deepEqual(await mapCostRecords('scraperapi','fixture',scraper.observations),[])
  for (const provider of ['serpapi','scrapingant','scraperapi']) {
    await assert.rejects(async () => {
      const http = createProviderHttp(findProvider(provider)!,{auth:'account-query-key',path:'/wrong'},key,
        async () => assert.fail('an unreviewed path must never receive a credential'))
      await http.get()
    },{code:'invalid_manifest'})
  }
})

test('DataForSEO requires successful API and task status and retains the local reporting date',async () => {
  const response = (status:number) => ({status_code:20000,tasks_count:1,tasks_error:status===20000?0:1,cost:0,tasks:[{status_code:status,
    cost:0,path:['v3','appendix','user_data'],result_count:1,data:{api:'appendix',function:'user_data'},result:[{
    money:{balance:-3.25,total:59.5,limits:{day:{total:60}},statistics:{day:{total:4.25,value:'2026-11-24'}}},
    rates:{limits:{minute:{total:2000}},statistics:{day:{total:42,value:'2026-11-24'}}}}]}]})
  const collect = (status:number) => collectProviderPage('dataforseo',{...key,username:'fixture-login'},now,undefined,
    mock('api.dataforseo.com',{'/v3/appendix/user_data':response(status)}))
  const p = await collect(20000)
  assert.deepEqual(p.observations.map(o=>[o.metricId,o.value]),[['dataforseo.balance','-3.25'],['dataforseo.total_deposits','59.5'],
    ['dataforseo.daily_spend','4.25'],['dataforseo.daily_spend_limit','60'],['dataforseo.daily_requests','42'],['dataforseo.minute_request_limit','2000']])
  assert.equal(p.observations[2]?.reportedDate,'2026-11-24')
  assert.equal(p.observations[2]?.periodStart,undefined)
  const failure=await collect(40501)
  assert.equal(failure.error,'invalid_response')
  assert.deepEqual(failure.observations,[])
})

test('Serpex keeps rolling organization totals and independent product data without storing private input',async()=>{
  const body = (days:number, total:number, credits?:{balance:number;totalUsed:number}) => ({
    organization_id:'fixture-private-organization', api_key:'fixture-private-key-label', period_days:days, effective_days:days,
    ...(credits?{credits}:{}),
    statistics:{totalRequests:total,successfulRequests:total-1,failedRequests:1,noResultsRequests:2,
      engineStats:{search:total-2,crawl:2}},
    recent_requests:[{id:12,organizationId:'fixture-private-organization',searchEngine:'search',
      responseTime:50,fromCache:false,contentRequested:true,createdAt:'2026-11-24T10:00:00.000Z',
      url:'https://target.example.invalid/private',query:'fixture-private-query'}]
  })
  const page = await collectProviderPage('serpex',key,now,undefined,mock('api.serpex.dev',{
    '/api/usage?days=1':body(1,10),
    '/api/usage?days=7':body(7,20),
    '/api/usage?days=30':body(30,40,{balance:175,totalUsed:825})
  }))
  assert.equal(page.error,undefined)
  const values = new Map(page.observations.filter(point=>point.resourceId==='account').map(point=>[point.metricId,point.value]))
  assert.equal(values.get('serpex.requests_1d'),'10')
  assert.equal(values.get('serpex.requests_7d'),'20')
  assert.equal(values.get('serpex.requests_30d'),'40')
  assert.equal(values.get('serpex.remaining_credits'),'175')
  assert.equal(values.get('serpex.credits_used'),'825')
  assert.ok(page.observations.some(point=>point.metricId==='serpex.product_requests_30d'&&point.resourceId==='product/search'&&point.value==='38'))
  assert.ok(page.observations.every(point=>point.periodStart===undefined&&point.periodEnd===undefined))
  assert.doesNotMatch(JSON.stringify(page),/fixture-private|target\.example\.invalid/)
  assert.deepEqual(await mapCostRecords('serpex','fixture',page.observations),[])
})
