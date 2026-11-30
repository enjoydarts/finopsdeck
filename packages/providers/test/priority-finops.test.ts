import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseLosslessJson, type Manifest } from '../../plugin-sdk/src/index.ts'
import { awsAccountPlanRequest } from '../../plugin-sdk/src/aws-freetier.ts'
import { priorityMetrics } from '../src/priority-metrics.ts'
import { prioritySupplemental } from '../src/priority-supplemental.ts'
import { observations } from '../src/collectors.ts'

const asOf = '2026-11-30T12:00:00.000Z'
function points(id: string, path: string, payload: unknown, resourceId = 'account') {
  const adapter = prioritySupplemental.get(id)!.find(item => item.path.includes(path) ||
    item.graphql?.operationName === path)!
  const manifest = {id,synthetic:false,metrics:priorityMetrics[id]!.map(([name,unit,kind]) => ({id:id+'.'+name,unit,kind}))} as Manifest
  const ctx = {asOf,manifest,resourceId}
  const raw = adapter.decode(parseLosslessJson(JSON.stringify(payload)) as Record<string,unknown>,ctx)
  return raw.length ? observations(ctx,raw) : []
}

test('AWS Free Tier signs the exact separate operation and keeps native offers and forecasts distinct',async () => {
  const req = await awsAccountPlanRequest(new URL('https://freetier.us-east-1.api.aws/'),{
    accessKeyId:'AKIA0000000000000000',secretAccessKey:'0'.repeat(40)
  },new Date(asOf),'GetFreeTierUsage')
  assert.equal(new Headers(req.headers).get('x-amz-target'),'AWSFreeTierService.GetFreeTierUsage')
  assert.deepEqual(JSON.parse(String(req.body)),{maxResults:1000})
  const offer = {service:'EC2',region:'us-east-1',unit:'Hrs',usageType:'BoxUsage',actualUsageAmount:3.875,limit:4,forecastedUsageAmount:6}
  const result = points('aws','/',{freeTierUsages:[offer,{...offer,region:'eu-west-1',actualUsageAmount:5}]})
  assert.equal(result.length,8)
  assert.equal(result[2]?.value,'0.125')
  assert.equal(result[3]?.quality,'estimated')
  assert.equal(result[6]?.value,'0')
  assert.match(result[0]!.resourceId,/EC2\/Hrs/)
  for (const body of [{freeTierUsages:[offer,offer]}, {freeTierUsages:[offer],nextToken:'page2'}]) {
    assert.throws(()=>points('aws','/',body),{code:'invalid_response'})
  }
})

test('OpenAI preserves explicit zeroes in a single daily bucket and reads its enforced USD limit in cents',() => {
  const payload = {object:'page',has_more:false,next_page:null,data:[{
    object:'bucket',start_time:1795910400,end_time:1795996800,results:[{object:'organization.usage.completions.result',
      input_tokens:1234,input_cached_tokens:0,num_model_requests:4}]
  }]}
  assert.deepEqual(points('openai','/usage/completions',payload).map(r=>[r.metricId,r.value]),[
    ['openai.daily_completion_input_tokens','1234'],['openai.daily_completion_input_cached_tokens','0'],['openai.daily_completion_requests','4']
  ])
  const limit={object:'organization.spend_limit',currency:'USD',interval:'month',threshold_amount:10055,enforcement:{status:'enforcing'}}
  assert.equal(points('openai','spend_limit',limit)[0]?.value,'100.55')
  assert.deepEqual(points('openai','spend_limit',{...limit,enforcement:{status:'inactive'}}),[])
})

test('Better Stack distinguishes included retention from billed storage and keeps per-product dollars',() => {
  const result=points('betterstack','pricing',{data:[{id:'logs:de',type:'price',attributes:{
    currency:'USD',price:0.05,quantity:1,unit:'GB',period:'month',included:3,included_unit:'day'
  }}]})
  assert.deepEqual(result.map(r=>[r.metricId,r.value,r.resourceId]),[
    ['betterstack.plan_price','0.05','price/logs%3Ade/GB/month'],
    ['betterstack.price_quantity','1','price/logs%3Ade/GB/month'],
    ['betterstack.included_quantity','3','price/logs%3Ade/day/month']
  ])
  const cost=points('betterstack','/usage',{meta:{from:'2026-11-29',to:'2026-11-29'},data:[{id:'logs',type:'usage_product',attributes:{cost:0.01}}]})
  assert.equal(cost[0]?.currency,'USD')
  assert.equal(cost[0]?.value,'0.01')
})

test('Railway Agent keeps a blocked zero hard limit, with no soft threshold at zero',() => {
  const result=points('railway','AgentUsage',{data:{agentUsage:{
    billingPeriodEnd:'2026-12-01T00:00:00Z',totalUsedCents:221,softLimitCents:0,hardLimitCents:0,usageRemaining:0
  }}},'workspace/test')
  assert.deepEqual(result.map(r=>[r.metricId,r.value]),[['railway.agent_spend','2.21'],['railway.agent_hard_limit','0'],['railway.agent_remaining_percent','0']])
})

test('GitHub quantities and discounts stay within their original SKU and unit',() => {
  const report={organization:'Test',timePeriod:{year:2026,month:11,day:29},usageItems:[
    {product:'Actions',sku:'linux',unitType:'minutes',grossQuantity:100,netQuantity:30,discountAmount:0.56,netAmount:0.24}
  ]}
  const result=points('github','/usage/summary',report,'organization/test')
  assert.equal(result.find(r=>r.metricId.endsWith('net_cost'))?.value,'0.24')
  assert.equal(result.find(r=>r.metricId.endsWith('discount_amount'))?.currency,'USD')
  assert.ok(result.every(r=>r.resourceId==='organization/test/Actions/linux/minutes'))
})

test('invoices only select the requested billing month; Mistral reports full aggregate even on a paginated breakdown',() => {
  const invoice=(invoice_uuid: string,invoice_period: string,amount: string)=>({invoice_uuid,invoice_period,amount})
  const result=points('digitalocean','invoices',{invoices:[invoice('a','2026-10','9.14'),invoice('b','2026-09','999')]})
  assert.deepEqual(result.map(r=>[r.value,r.periodStart]),[['9.14','2026-10-01T00:00:00.000Z']])
  const query={metadata:{has_more:true,query_params:{start:'2026-11-29T00:00:00Z',end:'2026-11-30T00:00:00Z',include_nb_api_calls:true}},groups:[],aggregates:{total_api_calls:5}}
  assert.deepEqual(points('mistral','usage/query',query).map(r=>[r.metricId,r.value]),[['mistral.daily_api_requests','5']])
})

test('only metered GitHub budgets become dollars and alert recipients stay out of observations',() => {
  const basic={budget_scope:'organization',budget_amount:0,prevent_further_usage:true}
  const rows=points('github','/budgets',{has_next_page:false,total_count:2,budgets:[
    {...basic,id:'usage',budget_product_skus:['actions_linux']},{...basic,id:'license',budget_product_skus:['copilot_business']}
  ]})
  assert.deepEqual(rows.map(r=>[r.metricId,r.value,r.currency]),[['github.hard_budget','0','USD']])
  const alerts=points('openai','/spend_alerts',{object:'list',has_more:false,data:[{object:'organization.spend_alert',
    threshold_amount:25001,interval:'month',id:'alert_test',currency:'USD',notification_channel:{recipients:['private@example.invalid']}}]})
  assert.equal(alerts[0]?.value,'250.01')
  assert.ok(!JSON.stringify(alerts).includes('private@'))
})

test('DigitalOcean prepaid funds, spend caps and auto top-up values are separate current settings',() => {
  const config={spend_limit:'150.99',prepay_amount:'50.00',prepay_threshold:'5.25',updated_at:'2026-11-15T00:00:00Z',is_auto_prepay_enabled:true}
  const rows=points('digitalocean','prepayment_config',{config,status:{eligible:true,balance:'0'}})
  assert.deepEqual(rows.map(r=>[r.metricId,r.value]),[
    ['digitalocean.prepaid_balance','0'],['digitalocean.prepaid_spend_limit','150.99'],['digitalocean.top_up_threshold','5.25'],['digitalocean.top_up_amount','50']
  ])
  assert.equal(rows[0]?.providerUpdatedAt,undefined)
  assert.equal(rows[3]?.providerUpdatedAt,'2026-11-15T00:00:00.000Z')
})

test('historical Better Stack dispatch reads dated reports and retains the upstream calendar day',async () => {
  const {collectProviderHistory}=await import('../src/index.ts')
  const visited: string[]=[]
  const page=await collectProviderHistory('betterstack',{apiKey:'fixture'},'2026-11-27',asOf,async input => {
    const url=new URL(String(input))
    visited.push(url.pathname)
    assert.equal(url.searchParams.get('from'),'2026-11-27')
    assert.equal(url.searchParams.get('to'),'2026-11-27')
    const meta={from:'2026-11-27',to:'2026-11-27'}
    if (url.pathname.endsWith('/logs')) return Response.json({meta:{...meta,product:'logs',dimension:'volume',unit:'bytes',resolution:'day'},
      data:[{type:'usage_logs_volume_item',id:'1',attributes:{values:[{date:'2026-11-27',finalized:true,value:55}]}}]})
    return Response.json({meta,data:[{id:'logs',type:'usage_product',attributes:{cost:0}}]})
  })
  assert.equal(page.error,undefined)
  assert.deepEqual(visited.sort(),['/api/v2/usage','/api/v2/usage/logs'])
  assert.deepEqual(page.observations.map(r=>[r.value,r.reportedDate,r.periodStart,r.observedAt]),[
    ['55','2026-11-27',undefined,asOf],['0','2026-11-27',undefined,asOf]
  ])
})

test('historical Railway dispatches only date-bounded resource usage for the selected workspace',async () => {
  const {collectProviderHistory}=await import('../src/index.ts')
  const workspaceId='86abe6a1-4671-4d24-86a8-c4bddda985b3'
  const page=await collectProviderHistory('railway',{apiKey:'fixture',workspaceId},'2026-11-27',asOf,async (input,init) => {
    assert.equal(String(input),'https://backboard.railway.com/graphql/v2')
    const query=JSON.parse(String(init?.body))
    assert.equal(query.operationName,'WorkspaceUsage')
    assert.deepEqual(query.variables,{workspaceId,timeFrom:'2026-11-27T00:00:00.000Z',timeTo:'2026-11-28T00:00:00.000Z'})
    return Response.json({data:{usage:[{measurement:'MEMORY_USAGE_GB',value:1.25,tags:{projectId:'p1'}}]}})
  })
  assert.equal(page.error,undefined)
  const [point]=page.observations
  assert.equal(point?.resourceId,'workspace/'+workspaceId+'/project/p1')
  assert.equal(point?.value,'1.25')
  assert.equal(point?.periodEnd,'2026-11-28T00:00:00.000Z')
})

test('historical Scaleway reads consumption, taxes and issued invoices with their explicit billing periods',async () => {
  const {collectProviderHistory}=await import('../src/index.ts')
  const organizationUuid='86abe6a1-4671-4d24-86a8-c4bddda985b3'
  const page=await collectProviderHistory('scaleway',{apiKey:'fixture',organizationUuid},'2026-10-31',asOf,async input=>{
    const path=new URL(String(input))
    if(path.pathname.endsWith('/invoices')) return Response.json({total_count:1,invoices:[{id:'i',organization_id:organizationUuid,
      billing_period:'2026-10',issued_date:'2026-11-02T00:00:00Z',total_taxed:{currency_code:'EUR',units:1,nanos:900000000}}]})
    assert.equal(path.searchParams.get('billing_period'),'2026-10')
    if(path.pathname.endsWith('/taxes')) return Response.json({total_count:1,taxes:[{currency:'EUR',total_tax_value:'0.14'}]})
    return Response.json({total_count:1,consumptions:[{consumer_id:organizationUuid,value:{currency_code:'EUR',units:1}}]})
  })
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(row=>[row.metricId,row.value,row.periodStart]),[
    ['scaleway.current_month_consumption','1','2026-10-01T00:00:00.000Z'],['scaleway.current_month_tax','0.14','2026-10-01T00:00:00.000Z'],
    ['scaleway.invoice_taxed_total','1.9','2026-10-01T00:00:00.000Z']
  ])
})
