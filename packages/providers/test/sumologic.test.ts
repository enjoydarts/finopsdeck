import assert from 'node:assert/strict'
import {test} from 'node:test'
import {parseLosslessJson,type Manifest} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/catalog.ts'
import {sumoDecoders,decodeBudgetPages} from '../sumologic/data.ts'
import {collectSumologicPage,sumologicStatusAdapter} from '../sumologic/adapter.ts'
import {sumologicMetrics} from '../sumologic/definition.ts'

const parse=(value:unknown)=>parseLosslessJson(JSON.stringify(value))
const root=findProvider('sumologic')!
const manifest:Manifest={...root,metrics:sumologicMetrics.map(([k,unit,kind])=>({id:'sumologic.'+k,kind,unit})),
  jobs:[{...root.jobs[0]!,maxRequests:15}]}
const at='2026-12-01T10:00:00.000Z'
const status={pricingModel:'credits',planType:'Paid',canUpdatePlan:false,applicationUse:'ALLOWED',accountActivated:true,totalCredits:0}
const child={orgId:'us2-00000000FF42A0C3',orgName:'private name',status:'Active',allocatedCredits:0,
  usages:{totalCreditsUsed:2.25,usagePercentage:108,forecastPercentage:118,usagePercentChangeWoW:-1.5}}
const budget={id:'0000000003343FDD',capacityBytes:125,usageBytes:0,usageStatus:'Normal',scope:'private budget scope',name:'private name'}
test('Sumo validates plan scope and distinguishes zero assigned credits from unknown allocation',()=>{
  const read=(body:unknown)=>sumoDecoders.status(parse(body))
  assert.ok(read(status).some(([key,value])=>key==='allocated_credits'&&value==='0'))
  const {totalCredits,...free}=status
  assert.ok(!read({...free,planType:'Free'}).some(([key])=>key==='allocated_credits'))
  for(const bad of [{...status,success:false},{...status,pricingModel:'other'},{...status,planType:'Foo'},
    {...status,applicationUse:'unknown'},{...status,totalCredits:0.5},{...status,has_more:true}])assert.throws(()=>read(bad),{code:'invalid_response'})
  assert.equal(sumologicStatusAdapter.path,'/api/v1/account/status')
})
test('Sumo preserves fractional forecasts and original child credit measurements without inferring money or billing windows',()=>{
  const forecast=sumoDecoders.forecast(parse({usagePercentage:108.5,forecastedUsage:39.75,forecastedUsagePercentage:135.1,remainingDays:0.125}))
  assert.deepEqual(forecast.map(([k,v,d])=>[k,v,d?.quality]),[['used_percent','108.5',undefined],['forecast_credits','39.75','estimated'],
    ['forecast_percent','135.1','estimated'],['forecast_remaining_seconds','10800','estimated']])
  const children=sumoDecoders.children(parse({data:[child]}))
  assert.equal(children.find(([k])=>k==='child_used_credits')?.[1],'2.25')
  assert.equal(children.find(([k])=>k==='child_usage_wow_change_percent')?.[1],'-1.5')
  assert.ok(children.every(([, ,d])=>d?.resourceId?.startsWith('child/us2-00000000ff42a0c3')&&!d.periodStart&&!d.periodEnd&&!d.currency))
  assert.ok(!JSON.stringify(children).includes('private'))
  assert.throws(()=>sumoDecoders.children(parse({data:[child,child]})),{code:'invalid_response'})
})
test('Sumo validates monitor, SLO and static quotas independently, and keeps explicit zero counts',()=>{
  assert.deepEqual(sumoDecoders.quota('fields')(parse({quota:8,remaining:0})).map(([k,v])=>[k,v]),
    [['resource_quota','8'],['resource_quota_remaining','0']])
  assert.throws(()=>sumoDecoders.quota('fields')(parse({quota:8,remaining:9})),{code:'invalid_response'})
  assert.throws(()=>sumoDecoders.monitors(parse([{monitorType:'Logs',usage:4,total:3,limit:8}])),{code:'invalid_response'})
  assert.throws(()=>sumoDecoders.slos(parse([{sliType:'Logs',usage:5},{sliType:'Logs',limit:5}])),{code:'invalid_response'})
  assert.equal(sumoDecoders.monitors(parse([{monitorType:'Logs',usage:0,limit:4,total:5}])).length,3)
  assert.equal(sumoDecoders.slos(parse([{sliType:'Monitors',usage:0,limit:0}])).length,2)
})
test('Sumo publishes only terminal budget inventories and withholds unknown or duplicate usage',async()=>{
  const read=(rows:unknown[])=>({get:async()=>parse(rows.shift())})
  const first={...budget,id:'0000000000000001',usageBytes:89,usageStatus:'Unknown'}
  const items=await decodeBudgetPages(read([{data:[first],next:'cursor'},{data:[budget]}]),'ingest')
  assert.equal(items.filter(([k])=>k==='ingest_budget_used_bytes').length,1)
  assert.equal(items.find(([k])=>k==='ingest_budget_used_bytes')?.[1],'0')
  assert.ok(!JSON.stringify(items).includes('private'))
  for(const bad of [[{data:[budget],next:'a'},{data:[budget]}],[{data:[],isTruncated:true}],
    [{data:[budget],next:'a'},{data:[],next:'a'}],[{data:[],next:'a'}]])await assert.rejects(decodeBudgetPages(read(bad),'ingest'),{code:'invalid_response'})
  const scans=await decodeBudgetPages(read([{data:[{budgetId:'000000000000002A',usage:0,usagePercentage:0}]}]),'scan')
  assert.deepEqual(scans.map(([k,v])=>[k,v]),[['scan_budget_used_bytes','0'],['scan_budget_used_percent','0']])
  const threePages=Array.from({length:3},(_,i)=>({data:[{...budget,id:'budget-'+i}],next:'next-'+i}))
  await assert.rejects(decodeBudgetPages(read(threePages),'ingest'),{code:'response_too_large'})
  const latest=await decodeBudgetPages(read([{data:[{...budget,budgetType:'dailyVolume'}],next:'end'},{data:[]}]),'ingest')
  assert.equal(latest.find(([k])=>k==='ingest_budget_daily_capacity_bytes')?.[1],'125')
})
test('Sumo public reads preserve healthy siblings on a forbidden status and keep the child POST fixed and empty',async()=>{
  const calls:string[]=[]
  const result=await collectSumologicPage(manifest,{site:'api.jp.sumologic.com',keyId:'id',apiKey:'key'},at,async(input,init)=>{
    const u=new URL(String(input))
    calls.push(u.pathname)
    assert.equal(u.origin,'https://api.jp.sumologic.com')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('id:key'))
    if(u.pathname==='/api/v1/account/status')return new Response(null,{status:403})
    if(u.pathname.endsWith('/usageForecast'))return Response.json({averageUsage:0})
    if(u.pathname.endsWith('/organizations/usages')){
      assert.equal(init?.method,'POST')
      assert.equal(init?.body,'{}')
      return Response.json({data:[child]})
    }
    assert.equal(init?.method,'GET')
    if(u.pathname.endsWith('/quota'))return Response.json({quota:10,remaining:0})
    if(u.pathname.endsWith('/usageInfo'))return Response.json([])
    assert.equal(u.search,'?limit=100')
    return Response.json({data:[]})
  })
  assert.equal(calls.length,11)
  assert.equal(result.error,'unauthorized')
  assert.ok(result.observations.some(p=>p.metricId==='sumologic.average_daily_credits'))
  assert.ok(result.observations.some(p=>p.metricId==='sumologic.child_used_credits'))
  assert.ok(!result.refreshMetricIds?.includes('sumologic.allocated_credits'))
  assert.equal(result.sources?.find(source=>source.id==='sumo-account-status')?.status,'unavailable')
  assert.equal(result.sources?.find(source=>source.id==='sumo-children')?.status,'available')
})
test('Sumo OAuth collections bind the bearer token to the selected deployment and keep authorization failures independent',async()=>{
  let reads=0
  const trueReceipt='2026-12-01T10:00:05.000Z'
  const result=await collectSumologicPage(manifest,{site:'api.sumologic.com'},at,async(input,init)=>{
    const url=new URL(String(input))
    reads++
    assert.equal(url.origin,'https://api.sumologic.com')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic.grant')
    if(url.pathname==='/api/v1/account/status')return Response.json(status)
    if(url.pathname==='/api/v1/account/usageForecast')return new Response(null,{status:429,headers:{'retry-after':'90'}})
    return new Response(null,{status:403})
  },undefined,()=>trueReceipt,'synthetic.grant')
  assert.equal(reads,11)
  assert.equal(result.error,'rate_limited')
  assert.ok(result.retryAt)
  assert.ok(result.observations.length>0&&result.observations.every(p=>p.observedAt===trueReceipt))
  await assert.rejects(collectSumologicPage(manifest,{site:'api.evil.invalid'},at,async()=>assert.fail(),undefined,undefined,'synthetic.grant'),{code:'invalid_credentials'})
})
