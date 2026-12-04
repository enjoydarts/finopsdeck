import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {syncProviderPage} from '../src/index.ts'
import {readCloudflareWorkersSubscription} from '../cloudflare/workers-subscription.ts'

const manifest = findProvider('cloudflare')!
const credentials = {accountId:'a1234567890bcdefa1234567890bcdef',apiKey:'fixture-cloudflare-key'}
const id = 'WORKERSFIXTURE1234'
const now = '2026-12-04T00:00:00.000Z'
const plan = {id:'WORKERS_PAID',is_contract:false,externally_managed:false,scope:'account'}
const subscription = {id,state:'Paid',frequency:'monthly',rate_plan:plan,
  current_period_start:'2026-12-01T10:00:00+01:00',current_period_end:'2027-01-01T10:00:00+01:00'}
const response = (result:unknown) => Response.json({success:true,errors:[],result})
const read = (result:unknown, at = now) => readCloudflareWorkersSubscription(manifest,credentials,id,at,async()=>response(result))

test('Cloudflare checks the exact account subscription over a scoped one-shot GET',async()=>{
  let calls=0
  const evidence=await readCloudflareWorkersSubscription(manifest,credentials,id,now,async (input,init)=>{
    calls++
    assert.equal(String(input),'https://api.cloudflare.com/client/v4/accounts/'+credentials.accountId+'/subscriptions/'+id)
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+credentials.apiKey)
    return response(subscription)
  })
  assert.equal(calls,1)
  assert.deepEqual(evidence,{state:'confirmed',subscription:{id,periodStart:'2026-12-01T09:00:00.000Z',
    periodEnd:'2027-01-01T09:00:00.000Z'}})
})

test('only a bound, active, full monthly Workers Paid subscription confirms the allowance',async()=>{
  for(const result of [
    {...subscription,state:'Cancelled'}, {...subscription,state:'Expired'},
    {...subscription,rate_plan:{...plan,id:'PARTNERS_WORKERS_ENT'}},
    {...subscription,rate_plan:{...plan,is_contract:true}},
    {...subscription,rate_plan:{...plan,externally_managed:true}},
    {...subscription,rate_plan:{...plan,scope:'zone'}}, {...subscription,frequency:'yearly'}
  ]) assert.deepEqual(await read(result),{state:'ineligible'})
  assert.deepEqual(await read(subscription,'2027-01-01T09:00:00.000Z'),{state:'ineligible'})
  assert.deepEqual(await read(subscription,'2026-12-01T09:00:00.000Z'),{state:'confirmed',subscription:{id,
    periodStart:'2026-12-01T09:00:00.000Z',periodEnd:'2027-01-01T09:00:00.000Z'}})
  for(const result of [
    {...subscription,state:undefined}, {...subscription,frequency:undefined},
    {...subscription,current_period_end:undefined},
    {...subscription,current_period_end:'2026-12-15T09:00:00Z'},
    {...subscription,current_period_start:'2026-12-01T09:00:00.000001Z'},
    {...subscription,rate_plan:{...plan,is_contract:undefined}}
  ]) assert.deepEqual(await read(result),{state:'unverified'})
  for(const result of [{...subscription,id:'OTHER'}, {...subscription,id:undefined}, null]) {
    await assert.rejects(read(result),{code:'invalid_response'})
  }
})

test('Cloudflare rejects untrusted lookup targets, duplicate response keys, and maintenance deadlines are preserved',async()=>{
  const noFetch:typeof fetch=async()=>assert.fail('unexpected request')
  await assert.rejects(readCloudflareWorkersSubscription(manifest,credentials,'../subscriptions',now,noFetch),
    {code:'invalid_response'})
  const duplicate=JSON.stringify(subscription).replace('"is_contract":false','"is_contract":true,"is_contract":false')
  await assert.rejects(readCloudflareWorkersSubscription(manifest,credentials,id,now,async()=>new Response(
    '{"success":true,"errors":[],"result":'+duplicate+'}',{headers:{'content-type':'application/json'}})),
    {code:'invalid_response'})
  const retry=new Date(Date.now()+120_000).toUTCString()
  await assert.rejects(readCloudflareWorkersSubscription(manifest,credentials,id,now,async()=>new Response(null,
    {status:503,headers:{'retry-after':retry}})),{code:'upstream_error',retryAt:Date.parse(retry)})
})

test('Cloudflare pairs the regular account snapshot with one verified Workers subscription read',async()=>{
  const observedAt='2026-12-04T12:00:00.000Z'
  const start='2026-12-03T00:00:00.000Z'
  const end='2027-01-03T00:00:00.000Z'
  const meter={BillingAccountId:credentials.accountId,ChargeCategory:'Usage',BillingCurrency:'USD',BillingPeriodStart:start,
    ChargePeriodStart:start,ChargePeriodEnd:'2026-12-04T00:00:00.000Z',ServiceName:'Workers Standard requests',
    ConsumedUnit:'requests',ConsumedQuantity:125,SubscriptionId:id,BilledCost:0,ContractedCost:0}
  async function snapshot(mode:'confirmed'|'cancelled'|'throttled'|'no-worker-meter'|'rolled-over'){
    const urls:string[]=[]
    const page=await syncProviderPage('cloudflare',credentials,{kind:'snapshot',observedAt,
      receivedAt:()=>mode==='rolled-over'?end:observedAt},async(input)=>{
        const path=new URL(String(input)).pathname
        urls.push(path)
        if(path.endsWith('/d1/database')) return Response.json({success:true,errors:[],result:[],result_info:{page:1,per_page:100,total_count:0}})
        if(path.endsWith('/graphql')) return Response.json({data:{viewer:{accounts:[{accountTag:credentials.accountId}]}}})
        if(path.endsWith('/billable-usage')) return Response.json({success:true,errors:[],result:mode==='no-worker-meter'?
          [{...meter,ServiceName:'R2 Standard Class A Operations'}]:[meter]})
        assert.equal(path,'/client/v4/accounts/'+credentials.accountId+'/subscriptions/'+id)
        if(mode==='throttled') return new Response(null,{status:429,headers:{'retry-after':'90'}})
        return response({...subscription,state:mode==='cancelled'?'Cancelled':'Paid',current_period_start:start,current_period_end:end})
      })
    return {page,urls}
  }
  const {page,urls}=await snapshot('confirmed')
  assert.equal(urls.length,4)
  const limit='cloudflare.workers_standard_included_requests'
  assert.deepEqual(page.observations.filter(point=>point.metricId===limit).map(point=>[point.value,point.periodStart,point.periodEnd,point.resetAt]),
    [['10000000',start,end,end]])
  assert.ok(page.refreshResourceMetrics?.some(scope=>scope.metricIds.includes(limit)))
  assert.ok(page.sources?.some(source=>source.id==='workers-allowance'&&source.status==='available'))
  for(const mode of ['throttled','cancelled','rolled-over'] as const){
    const {page:partial}=await snapshot(mode)
    assert.ok(!partial.observations.some(point=>point.metricId===limit))
    assert.ok(partial.observations.some(point=>point.metricId==='cloudflare.workers_standard_metered_requests'&&point.value==='125'))
    assert.ok(partial.observations.some(point=>point.kind==='cost'&&point.value==='0'))
    if(mode!=='cancelled') assert.equal(partial.refreshResourceMetrics,undefined)
    else assert.ok(partial.refreshResourceMetrics?.some(scope=>scope.metricIds.includes(limit)))
    if(mode==='throttled') assert.ok(partial.sources?.some(source=>source.id==='workers-allowance'&&source.error==='rate_limited'))
  }
  const other=await snapshot('no-worker-meter')
  assert.equal(other.urls.length,3)
  assert.ok(other.page.observations.some(point=>point.metricId==='cloudflare.r2_standard_metered_class_a'))
})
