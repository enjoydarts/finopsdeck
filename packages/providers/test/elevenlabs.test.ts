import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory,findProvider} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const key={apiKey:'fixture-key'},now='2026-12-01T06:00:00Z',bucket='2026-11-30T00:00:00Z'
const sub={character_count:128,character_limit:100,next_character_count_reset_unix:1798761600,tier:'enterprise',status:'active',
  billing_period:'annual_period',character_refresh_period:'monthly_period',can_extend_character_limit:true,max_credit_limit_extension:'unlimited',
  current_overage:{amount:'1.23',currency:'pln'},currency:'gbp',has_open_invoices:true,open_invoices:[{amount_due_cents:250,subtotal_cents:200,tax_cents:50}],
  next_invoice:{amount_due_cents:0,subtotal_cents:0,tax_cents:0},professional_voice_slots_used:3,professional_voice_slots_used_in_workspace:0}
const aggregate={columns:['bucket','reporting_workspace_id','fiat_currency','total_cost','total_charge_count'],column_types:['DateTime','String','String','Float','Float'],
  column_units:[null,null,null,'gbp',null],rows:[[bucket,'first-ws','gbp','8.000000000000000123',12],[bucket,'second-ws','gbp',0,0]]}
const product={columns:['bucket','product_type','fiat_charge_type','fiat_currency','total_cost','total_charge_count'],column_types:['DateTime','String','String','String','Float','Float'],
  column_units:[null,null,null,null,'gbp','s'],rows:[[bucket,'tts','compute','gbp','8.000000000000000123','12.005']]}
const credits={columns:['time','product_type','total_credits'],column_types:['DateTime','String','Float'],column_units:[null,null,'credits'],rows:[[bucket,'tts',0]]}
type Source='subscription'|'workspace-cost'|'product-cost'|'workspace-credits'
const defaults={'subscription':sub,'workspace-cost':aggregate,'product-cost':product,'workspace-credits':credits}
function fixture(substitute:Partial<Record<Source,unknown>>,date=bucket.slice(0,10)){
  return async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://api.elevenlabs.io')
    assert.equal(new Headers(init?.headers).get('xi-api-key'),key.apiKey)
    assert.equal(init?.redirect,'manual')
    let source:Source='subscription'
    if(url.pathname==='/v1/user/subscription')assert.equal(init?.method,'GET')
    else{
      assert.equal(init?.method,'POST')
      const body=JSON.parse(String(init?.body))
      assert.equal(body.start_time,Date.parse(date+'T00:00:00Z'));assert.equal(body.end_time,body.start_time+86400000);assert.equal(body.interval_seconds,86400)
      if(url.pathname.endsWith('/usage-by-product-over-time')){
        source='workspace-credits'; assert.equal(body.time_zone,'UTC');assert.deepEqual(body.group_by,['product_type'])
      }else{
        assert.equal(url.pathname,'/v1/workspace/analytics/usage')
        source=body.group_by.includes('reporting_workspace_id')?'workspace-cost':'product-cost'
        assert.deepEqual(body.group_by,source==='workspace-cost'?['reporting_workspace_id','fiat_currency']:['product_type','fiat_charge_type','fiat_currency'])
      }
    }
    const value=Object.hasOwn(substitute,source)?substitute[source]:defaults[source]
    return value instanceof Response?value:Response.json(value)
  }
}
const read=(responses:Partial<Record<Source,unknown>>={})=>collectProviderPage('elevenlabs',key,now,undefined,fixture(responses))
test('ElevenLabs keeps the requested UTC charge day when the response arrives after midnight',async()=>{
  const started='2026-12-01T23:59:59.000Z',received='2026-12-02T00:00:02.000Z'
  const page=await collectProviderPage('elevenlabs',key,started,undefined,fixture({}),()=>received)
  const analytics=page.observations.filter(point=>point.metricId.startsWith('elevenlabs.daily_'))
  assert.equal(analytics.length,5)
  for(const point of analytics){
    assert.equal(point.periodStart,'2026-11-30T00:00:00.000Z')
    assert.equal(point.periodEnd,'2026-12-01T00:00:00.000Z')
  }
  assert.equal(page.observations.find(point=>point.metricId==='elevenlabs.characters_used')?.observedAt,received)
})
test('ElevenLabs isolates reporting workspaces, base charges, quantity units, credits and subscription states',async()=>{
  const p=await read(),get=(id:string)=>p.observations.filter(x=>x.metricId==='elevenlabs.'+id)
  assert.deepEqual(get('daily_workspace_base_usage_cost').map(x=>[x.value,x.currency,x.resourceId,x.completeness,x.coverage,x.costEvidence?.billedCost]),[
    ['8.000000000000000123','GBP','workspace/first-ws','unknown','account',undefined],['0','GBP','workspace/second-ws','unknown','account',undefined]])
  assert.deepEqual(get('daily_product_billed_quantity').map(x=>[x.value,x.unit,x.coverage]),[['12.005','seconds','resource']])
  assert.equal(get('daily_product_base_usage_cost')[0]?.currency,'GBP')
  assert.equal(get('daily_workspace_product_credits')[0]?.value,'0')
  assert.equal(get('overage_unlimited')[0]?.value,'1');assert.equal(get('usage_based_billing_entitled')[0]?.value,'1')
  assert.equal(get('characters_remaining')[0]?.value,'0');assert.equal(get('maximum_credit_overage').length,0)
  assert.equal(get('professional_voice_slots_used')[0]?.value,'3');assert.equal(get('workspace_professional_voice_slots_used')[0]?.value,'0')
  assert.equal(get('current_overage_cost')[0]?.currency,'PLN')
  assert.equal(get('next_invoice_amount')[0]?.quality,'estimated')
  assert.equal(get('open_invoice_amount')[0]?.value,'2.5');assert.equal(get('open_invoice_amount')[0]?.periodStart,undefined)
  assert.equal(get('subscription_active_plan').length,0)
})
test('ElevenLabs rejects wrong day, truncated reports, mixed currency metadata and invalid quantities atomically',async()=>{
  for(const [label,response] of Object.entries({
    wrongDay:{...aggregate,rows:[[bucket.replace('30','29'),'first-ws','gbp',4,0]]},
    fractional:{...aggregate,rows:[[bucket.replace('00Z','00.000000001Z'),'first-ws','gbp',4,0]]},
    duplicate:{...aggregate,rows:[...aggregate.rows,aggregate.rows[0]]},header:{...aggregate,column_types:[]},
    type:{...aggregate,column_types:['String','String','String','Float','Float']},currency:{...aggregate,column_units:[null,null,null,'usd',null]},
    emptyCurrency:{...aggregate,rows:[[bucket,'first-ws',null,1,2]]},truncated:{...aggregate,has_more:true},
    partial:Response.json(aggregate,{status:206}),contentRange:Response.json(aggregate,{headers:{'content-range':'rows 0-1/5'}}),
    link:Response.json(aggregate,{headers:{link:'</page/2>; rel="next"'}}),
    duplicateJson:new Response(JSON.stringify(aggregate).replace('"rows":','"r\\u006fws":[],"rows":'),{headers:{'content-type':'application/json'}})
  })){
    const p=await read({'workspace-cost':response})
    assert.ok(!p.observations.some(x=>x.metricId.endsWith('.daily_workspace_base_usage_cost')),label)
    assert.ok(p.observations.some(x=>x.metricId.endsWith('.daily_workspace_product_credits')),label)
  }
})
test('ElevenLabs separates denied and empty sources, numeric versus unlimited caps and incomplete invoice evidence',async()=>{
  const s={...sub,max_credit_limit_extension:0,can_extend_character_limit:false,open_invoices:[],has_open_invoices:false,currency:null}
  const p=await read({subscription:s,'workspace-cost':new Response(null,{status:403}),'product-cost':{...product,rows:[]}})
  const get=(id:string)=>p.observations.filter(x=>x.metricId==='elevenlabs.'+id)
  assert.equal(get('maximum_credit_overage')[0]?.value,'0');assert.equal(get('overage_unlimited')[0]?.value,'0')
  assert.equal(get('usage_based_billing_entitled')[0]?.value,'0');assert.equal(get('next_invoice_amount').length,0);assert.equal(get('open_invoice_amount').length,0)
  assert.equal(get('daily_workspace_product_credits')[0]?.value,'0')
  assert.deepEqual(p.sources?.find(s=>s.id==='elevenlabs-workspace-cost'),{id:'elevenlabs-workspace-cost',status:'unavailable',error:'unauthorized'})
  assert.deepEqual(p.sources?.find(s=>s.id==='elevenlabs-product-cost'),{id:'elevenlabs-product-cost',status:'no_data'})
  assert.ok(p.refreshMetricIds?.includes('elevenlabs.daily_product_base_usage_cost'))
  assert.ok(!p.refreshMetricIds?.includes('elevenlabs.daily_workspace_base_usage_cost'))
  for(const r of [{...sub,open_invoices:[sub.open_invoices[0],sub.open_invoices[0]]},{...sub,has_open_invoices:false}]){
    const q=await read({subscription:r});assert.ok(!q.observations.some(x=>x.metricId.endsWith('.open_invoice_amount')))
  }
})
test('ElevenLabs history accepts only explicitly evidenced units and the selected complete UTC day',async()=>{
  const day='2026-11-01',start=day+'T00:00:00+00:00'
  const p=await collectProviderHistory('elevenlabs',key,day,now,fixture({'workspace-cost':{...aggregate,rows:[]},'product-cost':{...product,rows:[]},
    'workspace-credits':{...credits,rows:[[start,'tts','2.75']]}},day))
  assert.deepEqual(p.observations.map(x=>[x.value,x.metricId,x.periodStart]),[['2.75','elevenlabs.daily_workspace_product_credits',day+'T00:00:00.000Z']])
})
test('ElevenLabs SDK permits only fixed read routes, grouping and day window',()=>{
  const m=findProvider('elevenlabs')!
  for(const endpoint of [{path:'/v1/user',auth:'xi-api-key'},{path:'/v1/user/subscription',auth:'xi-api-key',emptyPost:true},
    {path:'/v1/workspace/analytics/usage',auth:'xi-api-key',json:()=>({start_time:0,end_time:0,group_by:['user_id']})}] as const)
    assert.throws(()=>createProviderHttp(m,endpoint,key,async()=>{throw Error()},100,now),{code:'invalid_manifest'})
})
test('ElevenLabs accepts a provider decimal Price and retains type-specific quantities with unspecified scale',async()=>{
  const p=await read({subscription:{...sub,current_overage:{amount:'+000.0050',currency:'eur'}},
    'product-cost':{...product,column_units:[null,null,null,null,'gbp','duration']}})
  assert.equal(p.observations.find(x=>x.metricId.endsWith('.current_overage_cost'))?.value,'0.005')
  const q=p.observations.find(x=>x.metricId.endsWith('.daily_product_billed_quantity'))
  assert.equal(q?.unit,'units');assert.match(q?.resourceId??'',/\/unit\/duration$/)
})
test('ElevenLabs rejects an unrequested grouping or a credit allowance substituted for usage',async()=>{
  const date='2026-11-30T00:00:00Z'
  const p=await read({
    'workspace-cost':{...aggregate,columns:[...aggregate.columns,'user_id'],column_types:[...aggregate.column_types,'String'],
      column_units:[...aggregate.column_units,null],rows:[[date,'ws','gbp',2,1,'individual']]},
    'workspace-credits':{...credits,columns:['time','product_type','remaining_credits']}
  })
  assert.ok(!p.observations.some(x=>x.metricId.endsWith('.daily_workspace_base_usage_cost')))
  assert.ok(!p.observations.some(x=>x.metricId.endsWith('.daily_workspace_product_credits')))
  assert.ok(p.observations.some(x=>x.metricId.endsWith('.daily_product_base_usage_cost')))
})
test('ElevenLabs invoice evidence ignores undocumented identity fields and rejects string cents and failed envelopes',async()=>{
  for(const [reason,testCase] of Object.entries({
    unknown:{...sub,open_invoices:[{amount_due_cents:1000,extra:'a'},{amount_due_cents:1000,extra:'b'}]},
    nested:{...sub,open_invoices:[{amount_due_cents:1000,discounts:[{discount_amount_off:1,extra:'a'}]},
      {amount_due_cents:1000,discounts:[{discount_amount_off:1,extra:'b'}]}]},
    unknownDiscount:{...sub,open_invoices:[{amount_due_cents:1000,discounts:[{extra:'a'}]},{amount_due_cents:1000,discounts:[]}]},
    quoted:{...sub,open_invoices:[{amount_due_cents:'1e3'}]},failed:{...sub,success:false},
    truncated:{...sub,is_truncated:true},continued:{...sub,nextPageToken:'more'},incomplete:{...sub,complete:false}
  })){
    const p=await read({subscription:testCase})
    assert.equal(p.sources?.find(s=>s.id==='elevenlabs-invoices')?.error,'invalid_response',reason)
    assert.ok(!p.observations.some(x=>x.metricId==='elevenlabs.open_invoice_amount'),reason)
    assert.ok(!p.refreshMetricIds?.includes('elevenlabs.open_invoice_amount'),reason)
  }
  const p=await read({subscription:{...sub,open_invoices:[{amount_due_cents:1000,tax_cents:12,extra:'a'},
    {amount_due_cents:1000,tax_cents:16,extra:'b'}]}})
  assert.equal(p.observations.find(x=>x.metricId==='elevenlabs.open_invoice_amount')?.value,'20')
})
test('ElevenLabs invoice validation and retirement never discard an independent subscription allowance',async()=>{
  for(const [body,status] of [
    [{character_count:1,character_limit:10},'no_data'],
    [{...sub,open_invoices:undefined},'unavailable'],[{...sub,has_open_invoices:undefined},'unavailable'],
    [{...sub,open_invoices:null,has_open_invoices:false},'unavailable']
  ] as const){
    const p=await read({subscription:body})
    assert.equal(p.sources?.find(s=>s.id==='elevenlabs-invoices')?.status,status)
    assert.ok(p.observations.some(x=>x.metricId==='elevenlabs.character_limit'))
    assert.ok(!p.refreshMetricIds?.includes('elevenlabs.open_invoice_amount'))
    assert.ok(!p.refreshResourceMetrics?.some(s=>s.metricIds.includes('elevenlabs.open_invoice_amount')))
  }
  const p=await read({subscription:{...sub,open_invoices:[],has_open_invoices:false,next_invoice:null}})
  assert.ok(p.refreshResourceMetrics?.some(s=>s.metricIds.includes('elevenlabs.open_invoice_amount')))
  assert.ok(p.refreshResourceMetrics?.some(s=>s.metricIds.includes('elevenlabs.next_invoice_amount')))
  assert.ok(!p.observations.some(x=>x.metricId==='elevenlabs.open_invoice_amount'))
})
