import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage,providerHistoryCadence} from '../src/index.ts'
import {mapProviderQuotaWindows} from '../src/quota-mapping.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const now = '2026-12-01T08:00:00.000Z'
const start = '2026-11-30T00:00:00.000Z'
const end = '2026-12-01T00:00:00.000Z'
const date = start.slice(0,10)
const auth = {apiKey:'fixture-admin'}
const balance = {canConsume:true,consumptionCurrency:'DIEM',balances:{usd:-2.53,diem:0,bundledCredits:null,earnedCredits:2},diemEpochAllocation:12}
const model = {modelName:'Example Model',modelType:'LLM',unitType:'tokens',totalUsd:1.25,totalDiem:0,totalUnits:10,
  breakdown:[{type:'Input',usd:1.25,diem:0,units:10},{type:'Output',usd:0,diem:0,units:0}]}
const web = {apiKeyId:null,description:'Web App',totalUsd:0,totalDiem:0,totalUnits:0}
const analytic = {lookback:date+':'+date,byDate:[{date,USD:1.25,DIEM:0}],byModel:[model],
  byKey:[web,{apiKeyId:'key_abc123',description:'private project label',totalUsd:1.25,totalDiem:0,totalUnits:10}],
  topModels:[],topKeyNames:[],byKeyDaily:[],byModelDaily:[]}
const uuid = 'e28e82dc-9df2-4b47-b726-d0a222ef2ab5'
const charge = {timestamp:start,sku:'example-image-unit',amount:-0.75,currency:'EARNED_CREDITS',units:1,
  pricePerUnitUsd:8,notes:'private notes',apiKeyId:uuid,inferenceDetails:null}
const balancePath = '/api/v1/billing/balance'
const analyticsPath = '/api/v1/billing/usage-analytics?startDate='+date+'&endDate='+date
const ledger = '/api/v1/billing/usage-history'
const first = ledger+'?pageSize=100&startTimestamp='+encodeURIComponent(start)+'&endTimestamp='+encodeURIComponent(end)
const next = ledger+'?cursor=abc_2'
const ordinary:Record<string,unknown> = {[balancePath]:balance,[analyticsPath]:analytic,
  [first]:{data:[charge,{...charge,apiKeyId:null,amount:100,currency:'USD'}],nextCursor:'abc_2'},
  [next]:{data:[{...charge,amount:-0.125}],nextCursor:null}}
function fetcher(changes:Record<string,unknown> = {}):typeof fetch {
  const routes = {...ordinary,...changes}
  return async (input,init) => {
    const url = new URL(String(input))
    assert.equal(url.origin,'https://api.venice.ai')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-admin')
    const target = url.pathname + url.search
    assert.ok(target in routes,target)
    const value = routes[target]
    return value instanceof Response ? value : Response.json(value)
  }
}
const collect = (changes?:Record<string,unknown>) => collectProviderPage('venice',auth,now,undefined,fetcher(changes))
test('Venice preserves payment instruments, complete UTC account usage and overlapping model, key and ledger details',async () => {
  const p = await collect()
  assert.equal(p.error,undefined)
  const rows=p.observations
  const metric=(key:string)=>rows.filter(row=>row.metricId==='venice.'+key)
  assert.deepEqual(metric('usd_balance').map(r=>[r.value,r.currency]),[['-2.53','USD']])
  assert.equal(metric('diem_balance')[0]?.unit,'diem')
  assert.equal(metric('diem_balance')[0]?.resetAt,'2026-12-02T00:00:00.000Z')
  assert.equal(metric('bundled_credits').length,0)
  assert.equal(metric('earned_credits')[0]?.value,'2')
  assert.deepEqual(metric('daily_model_quantity').map(r=>[r.value,r.unit]),[['10','tokens']])
  assert.deepEqual(metric('daily_model_breakdown_quantity').map(r=>r.value),['10','0'])
  assert.equal(metric('daily_key_usd').length,2)
  assert.deepEqual(metric('daily_ledger_earned_debits').map(r=>r.value),['0.875'])
  assert.equal(metric('daily_ledger_usd_debits').length,0)
  assert.equal(metric('daily_usd_cost')[0]?.periodStart,start)
  assert.equal(metric('daily_usd_cost')[0]?.periodEnd,end)
  const costs=await mapCostRecords('venice','connection',rows)
  assert.deepEqual(costs.map(c=>[c.reportedCost,c.billedCost,c.effectiveCost,c.billingCurrency]),[['1.25',null,null,'USD']])
  assert.doesNotMatch(JSON.stringify(p),/private project label|private notes|fixture-admin/)
  assert.equal(providerHistoryCadence('venice'),'day')
  const history=await collectProviderHistory('venice',auth,date,now,fetcher())
  assert.deepEqual(history.observations,rows.filter(r=>r.metricId.startsWith('venice.daily_')))
})
test('Venice requires confirmed provider ranges and numeric source values, with sparse funding retained independently',async () => {
  const empty={...analytic,byDate:[],byModel:[],byKey:[]}
  const none=await collect({[balancePath]:{...balance,balances:{usd:null,diem:null,bundledCredits:null,earnedCredits:null},diemEpochAllocation:0},
    [analyticsPath]:empty,[first]:{data:[],nextCursor:null}})
  assert.equal(none.error,undefined)
  assert.deepEqual(none.observations.map(r=>[r.metricId,r.value]),[['venice.usd_balance','0'],['venice.diem_allocation','0']])
  for (const bad of [{...analytic,lookback:'7d'},{...analytic,byDate:[{date:'2026-12-01',USD:0,DIEM:0}]},
    {...analytic,byDate:[{date,USD:'0',DIEM:0}]},{...analytic,byDate:[{date,USD:0}]},
    {...analytic,byModel:[model,model]}, {...analytic,byKey:[web,web]}]) {
    const page=await collect({[analyticsPath]:bad})
    assert.equal(page.error,'invalid_response')
    assert.ok(!page.observations.some(r=>r.metricId==='venice.daily_usd_cost'))
    assert.ok(page.observations.some(r=>r.metricId==='venice.usd_balance'))
  }
  const missing=await collect({[balancePath]:{...balance,balances:{diem:0,bundledCredits:null,earnedCredits:null}}})
  assert.equal(missing.error,'invalid_response')
  assert.ok(!missing.observations.some(r=>r.metricId==='venice.usd_balance'))
})
test('Venice discards partial, disordered, malformed and denied ledger reads while independent analytics survive',async () => {
  for (const [path,value] of [[first,{data:[{...charge,timestamp:end}],nextCursor:null}],
    [first,{data:[{...charge,timestamp:'2026-11-30T00:00:01Z'},charge],nextCursor:null}],
    [next,{data:[charge],nextCursor:'abc_2'}],[first,{data:[charge]}],[first,{data:[{...charge,currency:'VCU'}],nextCursor:null}]] as const) {
    const page=await collect({[path]:value})
    assert.equal(page.error,'invalid_response')
    assert.ok(!page.observations.some(r=>r.metricId.includes('ledger_')))
    assert.ok(page.observations.some(r=>r.metricId==='venice.daily_usd_cost'))
  }
  for(const [status,code] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[504,'upstream_error']] as const) {
    const p=await collect({[analyticsPath]:new Response(null,{status,headers:{'retry-after':'60'}})})
    assert.ok(p.sources?.some(s=>s.id==='venice-analytics' && s.error===code))
    assert.ok(p.observations.some(r=>r.metricId==='venice.usd_balance'))
  }
})

test('Venice preserves precision and typed model usage without adding unlike units on a key',async () => {
  const img = {...model,modelType:'IMAGE',modelName:'Test Image',unitType:'images',totalUnits:1,breakdown:undefined}
  const p=await collect({[analyticsPath]:{...analytic,byModel:[model,img]},
    [balancePath]:new Response('{"canConsume":true,"consumptionCurrency":"USD","balances":{"usd":-0.1234567890123456789,"diem":null,"bundledCredits":0,"earnedCredits":null},"diemEpochAllocation":0}',
      {headers:{'content-type':'application/json'}})})
  assert.equal(p.error,undefined)
  assert.equal(p.observations.find(r=>r.metricId==='venice.usd_balance')?.value,'-0.1234567890123456789')
  assert.equal(p.observations.find(r=>r.metricId==='venice.bundled_credits')?.value,'0')
  assert.deepEqual(p.observations.filter(r=>r.metricId==='venice.daily_model_quantity').map(r=>[r.value,r.unit]),[['10','tokens'],['1','images']])
  assert.ok(!p.observations.some(r=>r.metricId==='venice.daily_key_quantity'))
})

test('Venice walks older one-day partitions and publishes no debit prefix after budget exhaustion',async () => {
  const day='2025-12-01', dayStart=day+'T00:00:00.000Z', dayEnd='2025-12-02T00:00:00.000Z'
  const history=await collectProviderHistory('venice',auth,day,now,fetcher({
    ['/api/v1/billing/usage-analytics?startDate='+day+'&endDate='+day]:
      {...analytic,lookback:day+':'+day,byDate:[{date:day,USD:0,DIEM:0}],byKey:[],byModel:[]},
    [ledger+'?pageSize=100&startTimestamp='+encodeURIComponent(dayStart)+'&endTimestamp='+encodeURIComponent(dayEnd)]:
      {data:[],nextCursor:null}
  }))
  assert.deepEqual(history.observations.map(r=>[r.value,r.periodStart,r.periodEnd,r.observedAt]),
    [['0',dayStart,dayEnd,now],['0',dayStart,dayEnd,now]])
  let pages=0
  const ordinaryFetch=fetcher()
  const result=await collectProviderPage('venice',auth,now,undefined,async (input,init)=>{
    const url=new URL(String(input))
    if (url.pathname!==ledger) return ordinaryFetch(input,init)
    pages++
    assert.equal(url.searchParams.has('startTimestamp'),pages===1)
    assert.equal(url.searchParams.has('pageSize'),pages===1)
    assert.equal(url.searchParams.has('cursor'),pages!==1)
    return Response.json({data:[charge],nextCursor:'page_'+pages})
  })
  assert.equal(pages,8)
  assert.equal(result.error,'invalid_response')
  assert.ok(!result.observations.some(r=>r.metricId.includes('ledger_')))
  assert.ok(result.observations.some(r=>r.metricId==='venice.daily_usd_cost'))
})

test('Venice stamps balance at receipt and pairs exact signed DIEM with its own UTC epoch',async () => {
  const receipt='2026-12-02T00:00:00.001Z'
  const page=await collectProviderPage('venice',auth,now,undefined,fetcher({
    [balancePath]:{...balance,balances:{...balance.balances,diem:-0.125}}
  }),()=>receipt)
  assert.equal(page.error,undefined)
  const quota=mapProviderQuotaWindows('venice','connection',page.observations)
  assert.deepEqual(quota.map(w=>[w.used,w.limit,w.unit,w.windowStart,w.windowEnd,w.observedAt]),[
    ['12.125','12','diem','2026-12-02T00:00:00.000Z','2026-12-03T00:00:00.000Z',receipt]
  ])
  assert.equal(page.observations.find(p=>p.metricId==='venice.daily_usd_cost')?.periodStart,start)
  const absent=await collect({[balancePath]:{...balance,balances:{...balance.balances,diem:null}}})
  assert.deepEqual(mapProviderQuotaWindows('venice','connection',absent.observations),[])
})

test('Venice accepts each published day label only for the requested UTC day and exact midnight',async () => {
  for (const label of [date, date+'T00:00:00.000Z', date+'T00:00:00Z', date+'T00:00:00.000000000+00:00']) {
    const page=await collect({[analyticsPath]:{...analytic,byDate:[{date:label,USD:0.5,DIEM:10.25}]}})
    assert.equal(page.error,undefined,label)
    assert.equal(page.observations.find(r=>r.metricId==='venice.daily_usd_cost')?.value,'0.5')
  }
  for (const label of [date+'T00:00:00.000000001Z',date+'T01:00:00Z',date+'T00:00:00+01:00',
    date+'T00:00:00',end,'2026-11-29T00:00:00.000Z']) {
    const page=await collect({[analyticsPath]:{...analytic,byDate:[{date:label,USD:0.5,DIEM:10.25}]}})
    assert.equal(page.error,'invalid_response',label)
    assert.ok(!page.observations.some(r=>r.metricId==='venice.daily_usd_cost'))
  }
})
