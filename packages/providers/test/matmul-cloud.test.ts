import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage,findProvider} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/http.ts'

const now='2026-12-01T09:00:00.000Z',day='2026-11-30',auth={apiKey:'lmk_fixture'}
const account={balance_cents:333,frozen:false,verified:true,limits:{min_topup_cents:1000,max_topup_cents:30000,
  daily_topup_limit_cents:100000,daily_spend_limit_cents:12300,max_instances:2,max_jobs:1},window_24h:{spent_24h_cents:355,purchased_24h_cents:1000}}
const instance={id:'ins_sample',status:'running',num_gpus:2,hourly_price_cents:234,running_seconds:20,accrued_cost_cents:2,
  name:'private label',ip:'192.0.2.2',envs:{secret:'hidden-key'},ssh_command:'ssh privatehost'}
const posting=(id:string,kind:string,cents:number,at=day+'T04:00:00Z',fields:Record<string,unknown>={})=>({id,kind,amount_cents:cents,created_at:at,...fields})
const ledger=[posting('e6','usage_charge',-11,'2026-12-01T00:00:00Z'),posting('e5','usage_charge',-322,undefined,{instance_id:'ins_sample'}),
  posting('e4','credit_purchase',1000),posting('e3','refund',-55),posting('e2','adjustment',2),posting('e1','dispute',-20)]
type Fixture=(path:string,query:URLSearchParams,base:any)=>unknown
function fetcher(change?:Fixture):typeof fetch{return async(input,init)=>{
  const url=new URL(String(input))
  assert.equal(url.origin,'https://api.matmul.cloud')
  assert.equal(init?.method,'GET');assert.equal(init.redirect,'manual')
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+auth.apiKey)
  const data:Record<string,unknown>={'/v1/billing/':account,'/v1/billing/ledger':{entries:url.searchParams.has('before')?[]:ledger},'/v1/instances/':{instances:[instance]},
    '/v1/offers/':{offers:[{id:'offer-123',hourly_price_cents:250}]}}
  assert.ok(url.pathname in data)
  if(url.pathname==='/v1/billing/ledger')assert.equal(url.searchParams.get('limit'),'200')
  else assert.equal(url.search,'')
  const value=change?.(url.pathname,url.searchParams,data[url.pathname])??data[url.pathname]
  return value instanceof Response?value:Response.json(value)
}}
const collect=(change?:Fixture)=>collectProviderPage('matmul_cloud',auth,now,undefined,fetcher(change))
test('MatMul validates a freeze created after request start against the actual receipt',async()=>{
  const result=await collectProviderPage('matmul_cloud',auth,now,undefined,fetcher((path,q,body)=>path==='/v1/billing/' ?
    {...body,balance_cents:-50,frozen:true,frozen_at:'2026-12-01T09:00:00.400Z',grace_hours_remaining:0.5} : body),
    ()=>'2026-12-01T09:00:00.900Z')
  assert.equal(result.error,undefined)
  assert.equal(result.observations.find(p=>p.metricId==='matmul_cloud.credit_balance')?.value,'-0.5')
})
test('MatMul separates prepaid money, posted org charges, current quotes and instance estimates',async()=>{
  const result=await collect()
  assert.equal(result.error,undefined)
  const point=(k:string)=>result.observations.find(p=>p.metricId==='matmul_cloud.'+k)
  assert.equal(point('credit_balance')?.value,'3.33')
  assert.equal(point('min_topup')?.value,'10')
  assert.equal(point('job_limit')?.value,'1')
  assert.equal(point('spent_last_24h')?.periodStart,undefined)
  assert.deepEqual([point('daily_posted_usage_cost')?.value,point('daily_posted_usage_cost')?.reportedDate,point('daily_posted_usage_cost')?.periodStart],['3.22',day,undefined])
  assert.equal(point('daily_credit_purchase')?.value,'10');assert.equal(point('daily_refund')?.value,'-0.55')
  assert.equal(point('instance_accrued_cost')?.quality,'estimated')
  assert.equal(point('instance_running_seconds')?.quality,'estimated')
  assert.equal(point('offer_hourly_rate')?.unit,'money_per_hour');assert.equal(point('offer_hourly_rate')?.value,'2.5')
  assert.doesNotMatch(JSON.stringify(result),/private label|192\.0\.2|hidden-key|privatehost|lmk_fixture/)
})
test('MatMul follows validated before IDs and excludes current, older and cash transaction amounts',async()=>{
  const seen:string[]=[]
  const result=await collect((path,q,body)=>{
    if(path!=='/v1/billing/ledger')return body
    const cursor=q.get('before')??'';seen.push(cursor)
    if(!cursor)return {entries:Array.from({length:200},(_,i)=>posting('p'+i,'adjustment',1,'2026-12-01T02:00:00Z'))}
    assert.equal(cursor,'p199')
    return {entries:[...ledger,posting('old','usage_charge',-999,'2026-11-29T23:59:59.999999999Z')]}
  })
  assert.equal(result.error,undefined);assert.deepEqual(seen,['','p199'])
  assert.equal(result.observations.find(p=>p.metricId.endsWith('daily_posted_usage_cost'))?.value,'3.22')
})
test('MatMul stops after eight full pages and holds malformed or incomplete sources independently',async()=>{
  let reads=0
  const limited=await collect((path,q,body)=>path.endsWith('ledger')?{entries:Array.from({length:200},(_,i)=>posting('p'+(reads++),'usage_charge',-i))}:body)
  assert.equal(reads,1600);assert.equal(limited.error,'invalid_response');assert.ok(!limited.observations.some(p=>p.metricId.includes('daily_posted')))
  const invalid:Fixture[]=[
    (p,q,b)=>p.endsWith('ledger')?{entries:[ledger[0],ledger[0]]}:b,
    (p,q,b)=>p.endsWith('ledger')?{entries:[ledger[2],ledger[0]]}:b,
    (p,q,b)=>p.endsWith('ledger')?{entries:[posting('a','usage_charge',12)]}:b,
    (p,q,b)=>p.endsWith('ledger')?{entries:[posting('a','other_type',12)]}:b,
    (p,q,b)=>p.endsWith('billing/')?{...b,currency:'EUR'}:b,
    (p,q,b)=>p.endsWith('billing/')?{...b,balance_cents:'333'}:b,
    (p,q,b)=>p.endsWith('billing/')?{...b,limits:{...b.limits,max_instances:-1}}:b,
    (p,q,b)=>p.endsWith('offers/')?Response.json(b,{status:206}):b,
    (p,q,b)=>p.endsWith('ledger')?Response.json({entries:[]},{headers:{'content-range':'items 0-0/100'}}):b,
    (p,q,b)=>p.endsWith('instances/')?Response.json(b,{headers:{link:'</next>; rel="prev next"'}}):b
  ]
  for(const change of invalid){
    const result=await collect(change)
    assert.equal(result.error,'invalid_response')
    assert.ok(result.observations.length)
  }
})
test('MatMul backfills posting dates only and confines all authenticated routes',async()=>{
  const calls:string[]=[]
  const history=await collectProviderHistory('matmul_cloud',auth,'2026-11-29',now,fetcher((p,q,b)=>{calls.push(p);return {entries:q.has('before')?[]:[posting('old','usage_charge',-10,'2026-11-29T23:59:59Z')]}}))
  assert.equal(history.error,undefined);assert.deepEqual(calls,['/v1/billing/ledger','/v1/billing/ledger'])
  assert.equal(history.observations[0]?.reportedDate,'2026-11-29')
  assert.ok(history.observations.every(p=>p.reportedDate==='2026-11-29' && p.observedAt===now))
  const manifest=findProvider('matmul_cloud')!
  for(const path of ['/v1/billing/checkout','/v1/ssh-keys/','/v1/billing/ledger?before=other']){
    assert.throws(()=>createProviderHttp(manifest,{path,auth:'bearer'},auth,fetcher(),undefined,now),{code:'invalid_manifest'})
  }
  const http=createProviderHttp(manifest,{path:'/v1/billing/ledger',auth:'bearer'},auth,()=>assert.fail('outside cursor route'),undefined,now)
  for(const cursor of ['../abc','https://example.invalid/route','bad&limit=200',7])await assert.rejects(http.get(cursor),{code:'unsupported_cursor'})
})

test('MatMul keeps exact cent digits, current freeze state and per-entry signing without inferring a cycle',async()=>{
  const result=await collect((path,q,b)=>{
    if(path==='/v1/billing/')return {...b,frozen:true,frozen_at:'2026-11-30T12:00:00Z',grace_hours_remaining:0.5,frozen_reason:'private reason'}
    if(path.endsWith('ledger')&&!q.has('before'))return new Response('{"entries":[{"id":9007199254740993,"kind":"usage_charge","amount_cents":-9007199254740993,"created_at":"2026-11-30T00:00:00.000000001Z","job_id":"job_x"}]}',{headers:{'content-type':'application/json'}})
    return b
  })
  assert.equal(result.error,undefined)
  const point=(k:string)=>result.observations.find(p=>p.metricId==='matmul_cloud.'+k)
  assert.equal(point('daily_posted_usage_cost')?.value,'90071992547409.93')
  assert.equal(point('daily_resource_usage_charge')?.resourceId,'job/job_x')
  assert.equal(point('daily_resource_usage_charge')?.kind,'gauge')
  assert.equal(point('account_frozen')?.value,'1')
  assert.equal(point('freeze_grace_remaining_hours')?.value,'0.5')
  assert.equal(point('freeze_grace_remaining_hours')?.resetAt,undefined)
  assert.doesNotMatch(JSON.stringify(result),/private reason/)
})
test('MatMul reads every entry at the day boundary and distinguishes no postings from signed wallet movements',async()=>{
  let reads=0
  const result=await collect((path,q,b)=>{
    if(!path.endsWith('ledger'))return b
    reads++
    const stamp='2026-11-30T00:00:00Z'
    return {entries:q.get('before')==='end'?[]:q.has('before')?[posting('end','usage_charge',-15,stamp)]:
      Array.from({length:200},(_,i)=>posting('same'+i,'usage_charge',-1,stamp))}
  })
  assert.equal(reads,3)
  assert.equal(result.observations.find(p=>p.metricId.endsWith('daily_posted_usage_cost'))?.value,'2.15')
  const wallet=await collect((p,q,b)=>p.endsWith('ledger')&&!q.has('before')?{entries:[posting('a','adjustment',-300)]}:b)
  assert.equal(wallet.observations.find(p=>p.metricId.endsWith('daily_adjustment'))?.value,'-3')
  assert.equal(wallet.observations.find(p=>p.metricId.endsWith('daily_posted_usage_cost'))?.value,'0')
  const empty=await collect((p,q,b)=>p.endsWith('ledger')?{entries:[]}:b)
  assert.equal(empty.error,undefined)
  assert.ok(!empty.observations.some(p=>p.metricId.endsWith('daily_posted_usage_cost')))
})
test('MatMul leaves independent viewer sources available when owner billing access fails',async()=>{
  for(const [status,code] of [[401,'unauthorized'],[403,'unauthorized'],[429,'rate_limited'],[502,'upstream_error'],[503,'upstream_error']] as const){
    const r=await collect((p,q,b)=>p.startsWith('/v1/billing/')?new Response(null,{status,headers:{'retry-after':'35'}}):b)
    assert.equal(r.error,code)
    assert.ok(!r.observations.some(p=>p.metricId.endsWith('credit_balance')||p.metricId.endsWith('daily_posted_usage_cost')))
    assert.ok(r.observations.some(p=>p.metricId.endsWith('offer_hourly_rate')))
  }
})

test('MatMul accepts the complete day when the eighth page crosses the start',async()=>{
  let reads=0
  const result=await collect((path,q,base)=>{
    if(!path.endsWith('ledger'))return base
    const page=reads++
    if(page) assert.equal(q.get('before'),'p'+(page*200-1))
    const entries=Array.from({length:200},(_,i)=>posting('p'+(page*200+i),'usage_charge',-1))
    if(page===7) entries[199]=posting('old','usage_charge',-1000,'2026-11-29T23:59:59Z')
    return {entries}
  })
  assert.equal(result.error,undefined);assert.equal(reads,8)
  assert.equal(result.observations.find(p=>p.metricId.endsWith('daily_posted_usage_cost'))?.value,'15.99')
  assert.equal(findProvider('matmul_cloud')?.jobs[0]?.maxRequests,11)
})

test('MatMul withholds every source that receives an error or undocumented pagination envelope',async()=>{
  const sources=[
    ['/v1/billing/','credit_balance'],['/v1/billing/ledger','daily_posted_usage_cost'],
    ['/v1/offers/','offer_hourly_rate'],['/v1/instances/','instance_hourly_rate']
  ] as const
  for(const [path,key] of sources){
    for(const extra of [{error:'partial result'},{total:2},{meta:{pagination:{remaining:1}}}]){
      const r=await collect((p,q,b)=>p===path?{...b,...extra}:b)
      assert.equal(r.error,'invalid_response')
      assert.ok(!r.observations.some(o=>o.metricId==='matmul_cloud.'+key))
      assert.ok(r.observations.length)
    }
  }
  const r=await collect((p,q,b)=>p.endsWith('ledger') && q.has('before')?{entries:[],total:2}:b)
  assert.equal(r.error,'invalid_response')
  assert.ok(!r.observations.some(o=>o.metricId==='matmul_cloud.daily_posted_usage_cost'))
})

test('MatMul withdraws only a completely empty posting day and retains the receipt on a history reread', async () => {
  const expected = { metricId: 'matmul_cloud.daily_posted_usage_cost', resourceId: 'account', reportedDate: day, observedAt: now }
  const empty = await collect((p,q,b) => p.endsWith('ledger') ? {entries:[]} : b)
  assert.deepEqual(empty.withdrawnCosts, [expected])
  assert.equal(empty.sources?.find(source => source.id==='matmul-ledger')?.status, 'no_data')
  const history = await collectProviderHistory('matmul_cloud',auth,'2026-11-20',now,fetcher(() => ({entries:[]})))
  assert.deepEqual(history.withdrawnCosts, [{...expected,reportedDate:'2026-11-20'}])
  assert.deepEqual(history.observations, [])
  const moneyOnly = await collect((p,q,b) => p.endsWith('ledger') ? {entries:q.has('before')?[]:[posting('c','credit_purchase',50)]} : b)
  assert.deepEqual(moneyOnly.withdrawnCosts ?? [], [])
  assert.equal(moneyOnly.observations.find(point => point.metricId===expected.metricId)?.value, '0')
  const partial = await collect((p,q,b) => p.endsWith('ledger') ? new Response(null,{status:502}) : b)
  assert.deepEqual(partial.withdrawnCosts ?? [], [])
  assert.equal(partial.sources?.find(source => source.id==='matmul-ledger')?.status, 'unavailable')
})
