import test from 'node:test'
import assert from 'node:assert/strict'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'
import {createProviderHttp,ProviderError} from '../../plugin-sdk/src/index.ts'
import {findProvider} from '../src/catalog.ts'

const key={apiKey:'fixture'}
const now='2026-12-01T11:00:00.000Z'
const date='2026-11-30'
const disabled={is_enabled:false,included_credits:0,used_credits:0,left_credits:0}
const prices={plans:[{is_current:false,id:'candidate'},{is_current:true,id:'active',precommit:100,product_prices:{
  dc:{price_groups:[{name:'standard',prices:{req:1.123,gb:0,compute_hour:0.105}}]}}}]}
const recharge={regular:{available:true,enabled:false,amount:null,threshold:null,limits:{min_amount:50,max_amount:2000},pmethod_id:'private'},
  dataset:{available:false,enabled:false,pmethod_id:null}}
type Reply=(path:string,dimension:string,from:string)=>unknown
const fixture:Reply=(path,dimension,from)=>{
  if (path==='/status') return {status:'active',customer:'cust-01',ip:'private'}
  if (path==='/customer/balance') return {balance:220,credit:3,prepayment:20,pending_costs:1.55}
  if (path==='/trials/free_tier') return disabled
  if (path==='/billing/autorecharge') return recharge
  if (path==='/pricing_plans') return prices
  return dimension==='products' ? new Response('{"'+from+'":{"dc":9007199254740993.1001,"web":-0.1}}',{headers:{'Content-Type':'application/json'}}) :
    {[from]:{'native/id':0}}
}
function mock(reply:Reply=fixture,calls:string[]=[]) {
  return (async (url,init)=>{
    const u=new URL(String(url))
    assert.equal(u.origin,'https://api.brightdata.com')
    assert.equal(u.search,'')
    const body=init?.body ? JSON.parse(String(init.body)) : undefined
    assert.equal(init?.method,body?'POST':'GET')
    if(body) {
      assert.equal(u.pathname,'/costs/export/json')
      assert.deepEqual(Object.keys(body).sort(),['dimension','filters','from','to'])
      assert.deepEqual(body.filters,{})
      assert.equal(Date.parse(body.to)-Date.parse(body.from),86400000)
    }
    calls.push(body?.dimension??u.pathname)
    const response=reply(u.pathname,body?.dimension,body?.from)
    return response instanceof Response?response:Response.json(response)
  }) as typeof fetch
}
const collect=(reply:Reply,calls?:string[])=>collectProviderPage('brightdata',key,now,undefined,mock(reply,calls))
test('Bright Data preserves exact UTC billed products, independent views, funding and native prices',async()=>{
  const calls:string[]=[]
  const page=await collect(fixture,calls)
  assert.equal(calls.length,13)
  assert.equal(new Set(calls).size,13)
  assert.equal(page.error,undefined)
  const get=(id:string)=>page.observations.filter(p=>p.metricId==='brightdata.'+id)
  const [total]=get('daily_cost')
  assert.equal(total?.value,'9007199254740993.0001')
  assert.equal(total?.periodStart,date+'T00:00:00.000Z')
  assert.equal(total?.periodEnd,'2026-12-01T00:00:00.000Z')
  assert.equal(total?.costEvidence?.billedCost,total?.value)
  assert.equal(total?.resourceId,'account')
  assert.equal(get('daily_product_cost').length,2)
  assert.equal(get('daily_zone_cost')[0]?.kind,'gauge')
  assert.equal(get('free_credits_left')[0]?.value,'0')
  assert.equal(get('free_credits_left')[0]?.resetAt,undefined)
  assert.equal(get('plan_monthly_commitment')[0]?.value,'100')
  assert.ok(get('plan_unit_price').some(p=>p.resourceId.endsWith('/1000_requests') && p.value==='1.123'))
  assert.ok(get('plan_unit_price').some(p=>p.resourceId.endsWith('/gb') && p.value==='0'))
  assert.equal(get('recharge_minimum')[0]?.value,'50')
  assert.equal(get('recharge_amount').length,0)
  assert.ok(page.refreshMetricIds?.includes('brightdata.recharge_amount'))
  assert.equal(JSON.stringify(page).includes('private'),false)
})
test('Bright Data rejects partial transport and contradictory free tiers, preserving independent sources',async()=>{
  for (const output of [new Response('{"2026-11-30":{"x":7}}',{status:206,headers:{'Content-Type':'application/json'}}),new Response('{"2026-11-30":{"x":7}}',{headers:{'Content-Type':'application/json',Link:'</more>; rel="next"'}}),
    {'2026-12-01':{x:7}},{[date]:{x:'7'}},{[date]:{x:null}}]) {
    const page=await collect((p,d,f)=>d==='products'?output:p==='/trials/free_tier'?{...disabled,left_credits:10}:fixture(p,d,f))
    assert.equal(page.error,'invalid_response')
    assert.ok(!page.observations.some(o=>o.metricId==='brightdata.daily_cost'||o.metricId==='brightdata.free_credit_limit'))
    assert.ok(!page.refreshMetricIds?.includes('brightdata.free_credits_left'))
    assert.ok(page.observations.some(o=>o.metricId==='brightdata.daily_zone_cost'))
  }
})
test('Bright Data history only requests supported cost views and contemporary identity',async()=>{
  const calls:string[]=[]
  const hist=await collectProviderHistory('brightdata',key,'2025-12-31',now,mock(fixture,calls))
  assert.equal(calls.length,9)
  assert.ok(calls.includes('/status'))
  assert.ok(hist.observations.every(p=>p.periodStart==='2025-12-31T00:00:00.000Z'))
  for(const value of [{}, {[date]:{}}, {[date]:{dc:0}}]) {
    const page=await collect((p,d,f)=>d==='products'?value:fixture(p,d,f))
    assert.equal(page.observations.find(p=>p.metricId==='brightdata.daily_cost')?.value,
      Object.values(value).some(v=>Object.hasOwn(v,'dc'))?'0':undefined)
  }
})
test('Bright Data only permits the fixed account reads and one-day unfiltered exports',()=>{
  const manifest=findProvider('brightdata')!
  for(const endpoint of [{path:'/billing/autorecharge',emptyPost:true},{path:'/status?customer=other'},
    {path:'/costs/export/json',json:()=>({from:'2026-10-01',to:'2026-12-01',dimension:'domains',filters:{}})}]) {
    assert.throws(()=>createProviderHttp(manifest,{auth:'bearer',...endpoint},key,mock(),undefined,now),ProviderError)
  }
})
test('Bright Data preserves daily corrections, independent rounded credits and configured payment thresholds',async()=>{
  const page=await collect((p,d,f)=>{
    if(p==='/trials/free_tier') return {is_enabled:true,included_credits:5000,used_credits:2,left_credits:4999}
    if(p==='/billing/autorecharge') return {...recharge,regular:{...recharge.regular,enabled:true,amount:100,threshold:25}}
    if(d==='products') return {[f]:{adjustment:-1.25}}
    return fixture(p,d,f)
  })
  assert.equal(page.error,undefined)
  const values=Object.fromEntries(page.observations.map(p=>[p.metricId,p.value]))
  assert.equal(values['brightdata.free_credits_used'],'2')
  assert.equal(values['brightdata.free_credits_left'],'4999')
  assert.equal(values['brightdata.recharge_threshold'],'25')
  assert.equal(values['brightdata.recharge_amount'],'100')
  assert.equal(values['brightdata.daily_cost'],'-1.25')
})
test('Bright Data distinguishes HTTP permission and rate errors, invalid plan identity and genuine empty sources',async()=>{
  const page=await collect((p,d,f)=>{
    if(p==='/billing/autorecharge') return new Response('Forbidden',{status:403})
    if(p==='/pricing_plans') return {plans:[prices.plans[1],prices.plans[1]]}
    if(d==='zones') return new Response('Slow down',{status:429,headers:{'Retry-After':'60'}})
    if(d==='collectors') return {}
    return fixture(p,d,f)
  })
  const source=(id:string)=>page.sources?.find(s=>s.id==='brightdata-'+id)
  assert.equal(source('auto-recharge')?.error,'unauthorized')
  assert.equal(source('pricing')?.error,'invalid_response')
  assert.equal(source('cost-zones')?.error,'rate_limited')
  assert.equal(source('cost-collectors')?.status,'no_data')
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  assert.ok(page.observations.some(p=>p.metricId==='brightdata.daily_cost'))
  assert.ok(!page.refreshMetricIds?.includes('brightdata.daily_zone_cost'))
  assert.ok(page.refreshMetricIds?.includes('brightdata.daily_collector_cost'))
})
test('Bright Data rejects repeated wire keys before summing a daily export',async()=>{
  const json=(body:string)=>new Response(body,{headers:{'Content-Type':'application/json'}})
  for(const fields of ['"dc":8,"dc":-2',String.raw`"dc":8,"\u0064c":-2`]) {
    const page=await collect((p,d,f)=>d==='products'?json('{"'+f+'":{'+fields+'}}'):fixture(p,d,f))
    assert.equal(page.sources?.find(s=>s.id==='brightdata-cost-products')?.error,'invalid_response')
    assert.ok(!page.observations.some(p=>p.metricId==='brightdata.daily_cost'))
    assert.ok(page.observations.some(p=>p.metricId==='brightdata.daily_zone_cost'))
  }
})
