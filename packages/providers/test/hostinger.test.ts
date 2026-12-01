import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {collectHostingerAccountReports,collectHostingerResourcePage,listHostingerResources} from '../hostinger/adapter.ts'
const manifest=findProvider('hostinger')!,creds={apiKey:'fixture'},at='2026-12-03T12:00:00.000Z',profile='550e8400-e29b-41d4-a716-446655440000'
const subscriptions=[{id:'sub1',status:'active',is_auto_renewed:true,billing_period:1,billing_period_unit:'month',
  currency_code:'EUR',total_price:1250,renewal_price:0,next_billing_at:'2027-01-01T12:13:14Z'}]
const limits={limit:10,used:12,remaining:0}
const fetcher:typeof fetch=async(input,init)=>{
  assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  const u=new URL(String(input));assert.equal(u.origin,'https://developers.hostinger.com')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
  switch(u.pathname){
    case '/api/billing/v1/subscriptions':return Response.json(subscriptions)
    case '/api/vps/v1/virtual-machines':return Response.json([{id:1,cpus:2,memory:1000,disk:4000,bandwidth:0,state:'running',hostname:'private-host'}])
    case '/api/gpu/v1/instances':return Response.json([{id:2,status:'running',pool:{gpus:1,vram:32},pool_instance:{cpu_cores:4,ram:64,storage:128,price_per_hour:35}}])
    case '/api/reach/v1/profiles':return Response.json([{resource_id:8,profiles:[{uuid:profile,domain:'private.example'},{uuid:'550e8400-e29b-41d4-a716-446655440001'}]}])
    case '/api/reach/v1/profiles/'+profile+'/limits':return Response.json({emails:limits,recipients:{limit:12,used:0,remaining:12},ai_credits:limits,
      period_start:'2026-12-01T00:00:00Z',period_end:'2026-12-31T23:59:59Z'})
    case '/api/billing/v1/catalog':{
      const cat=u.searchParams.get('category')
      return Response.json(cat==='VPS'?[{id:'kvm',category:cat,prices:[{id:'kvm-eur',currency:'EUR',price:1299,first_period_price:599,period:1,period_unit:'month'}]}]:[])
    }
    default:assert.fail('unexpected route '+u.pathname)
  }
}
test('Hostinger keeps account prices, renewal quotes, compute capacity and shared-order limits distinct',async()=>{
  const inventory=await listHostingerResources(manifest,creds,at,fetcher)
  assert.deepEqual(inventory.resources.map(r=>r.id).sort(),['gpu/2','reach-order/8','subscription/sub1','vps/1'])
  const points=inventory.observations
  assert.equal(points.find(p=>p.metricId==='hostinger.subscription_price')?.value,'12.5')
  const quote=points.find(p=>p.metricId==='hostinger.scheduled_renewal_quote')
  assert.equal(quote?.value,'0');assert.equal(quote?.quality,'estimated');assert.equal(quote?.periodStart,undefined)
  assert.equal(points.find(p=>p.metricId==='hostinger.gpu_hourly_rate')?.unit,'credits_per_hour')
  assert.ok(!JSON.stringify(inventory).includes('private'))
  const catalog=await collectHostingerAccountReports(manifest,creds,at,{fetcher})
  assert.deepEqual(catalog.observations.map(p=>[p.value,p.currency]),[['12.99','EUR'],['5.99','EUR']])
  const reach=await collectHostingerResourcePage(manifest,creds,['reach-order/8'],at,{fetcher})
  assert.ok(reach.observations.every(p=>p.resourceId==='reach-order/8'&&p.resetAt==='2027-01-01T00:00:00.000Z'))
  assert.equal(reach.observations.find(p=>p.metricId==='hostinger.reach_emails_remaining')?.value,'0')
})

const sec=(utc:string)=>String(Date.parse(utc)/1000)
test('VPS history selects the latest native sample inside the closed day with fixed query bounds',async()=>{
  const calls:string[]=[]
  const older=sec('2026-10-01T00:00:00Z'),latest=sec('2026-10-01T23:59:59Z'),end=sec('2026-10-02T00:00:00Z')
  const history=await collectHostingerResourcePage(manifest,creds,['vps/1','gpu/2'],at,{date:'2026-10-01',fetcher:async input=>{
    const u=new URL(String(input));calls.push(u.pathname)
    assert.deepEqual([...u.searchParams],[['date_from','2026-10-01T00:00:00.000Z'],['date_to','2026-10-02T00:00:00.000Z']])
    return new Response('{"cpu_usage":{"unit":"%","usage":{"'+latest+'":12.34,"'+end+'":99,"'+older+'":0}},"ram_usage":{"unit":"bytes","usage":{"'+older+'":9007199254740993}},"disk_space":null,"uptime":{"unit":"milliseconds","usage":{"'+latest+'":0}}}',{headers:{'content-type':'application/json'}})
  }})
  assert.deepEqual(calls,['/api/vps/v1/virtual-machines/1/metrics'])
  assert.deepEqual(history.observations.map(p=>[p.value,p.providerUpdatedAt,p.reportedDate,p.periodStart,p.periodEnd]),[
    ['12.34','2026-10-01T23:59:59.000Z','2026-10-01',undefined,undefined],['9007199254740993','2026-10-01T00:00:00.000Z','2026-10-01',undefined,undefined],
    ['0','2026-10-01T23:59:59.000Z','2026-10-01',undefined,undefined]])
  await assert.rejects(collectHostingerResourcePage(manifest,creds,['vps/1'],at,{date:'2026-12-03'}),{code:'invalid_timestamp'})
  await assert.rejects(collectHostingerResourcePage(manifest,creds,['vps/1'],at,{date:'2026-02-30'}),{code:'invalid_timestamp'})
})
test('GPU observations retain the latest value of each supplied field with its own measurement time',async()=>{
  const earlier=Number(sec('2026-12-03T11:04:00Z')),later=Number(sec('2026-12-03T11:59:00Z'))
  const options={fetcher:async(input:RequestInfo|URL)=>{
    const u=new URL(String(input));assert.equal(u.pathname,'/api/gpu/v1/instances/2/metrics');assert.equal(u.search,'')
    return Response.json([{timestamp:later,gpu_percentage:0},{timestamp:earlier,gpu_percentage:60,cpu_percentage:11.25,gpu_tflops:44.5}])
  }}
  const page=await collectHostingerResourcePage(manifest,creds,['gpu/2'],at,options)
  assert.deepEqual(page.observations.map(p=>[p.value,p.unit,p.providerUpdatedAt]),[
    ['0','percent','2026-12-03T11:59:00.000Z'],['11.25','percent','2026-12-03T11:04:00.000Z'],['44.5','tflops','2026-12-03T11:04:00.000Z']])
  assert.deepEqual((await collectHostingerAccountReports(manifest,creds,at,{...options,date:'2026-10-01'})).observations,[])
})
test('a failed inventory family keeps its peers and carries no completion proof',async()=>{
  for(const bad of [()=>Response.json({data:[],meta:{next_page:2}}),()=>new Response('[]',{status:206}),
    ()=>new Response('[]',{headers:{link:'</untrusted>; rel="next"'}}),()=>Response.json([{id:1,state:'running'},{id:1,state:'stopped'}]),
    ()=>new Response('[{"id":1,"state":"running","state":"stopped"}]',{headers:{'content-type':'application/json'}}),()=>Response.json([{id:1,state:'running',error:'partial'}])]){
    const page=await listHostingerResources(manifest,creds,at,async(...args)=>String(args[0]).endsWith('/virtual-machines')?bad():fetcher(...args))
    assert.equal(page.sources?.find(s=>s.id==='hostinger-vps-inventory')?.error,'invalid_response')
    assert.deepEqual(page.completedResourcePrefixes,['subscription/','gpu/','reach-order/'])
    assert.ok(page.observations.find(p=>p.metricId==='hostinger.subscription_price'))
  }
  const partial=await listHostingerResources(manifest,creds,at,async(...args)=>String(args[0]).endsWith('/instances')?new Response('{}',{status:403}):fetcher(...args))
  assert.ok(!partial.completedResourcePrefixes.includes('gpu/'))
  const empty=await listHostingerResources(manifest,creds,at,async()=>Response.json([]))
  assert.deepEqual(empty.completedResourcePrefixes,['subscription/','vps/','gpu/','reach-order/'])
  assert.equal(empty.observations.length,1);assert.equal(empty.observations[0]?.value,'0')
})
test('Reach shared orders resolve one private profile and validate overages and reset bounds',async()=>{
  for(const overwrite of [{emails:{limit:10,used:12,remaining:2}},{period_end:'2026-12-31T12:00:00Z'},
    {period_start:'2026-11-01T00:00:00Z',period_end:'2026-11-30T23:59:59Z'},{emails:{limit:10,used:12}}]){
    const seen:string[]=[]
    const page=await collectHostingerResourcePage(manifest,creds,['reach-order/8'],at,{fetcher:async(...args)=>{
      seen.push(new URL(String(args[0])).pathname)
      return seen.length===1?fetcher(...args):Response.json({emails:limits,period_start:'2026-12-01T00:00:00Z',period_end:'2026-12-31T23:59:59Z',...overwrite})
    }})
    assert.equal(seen.length,2);assert.equal(seen[1],'/api/reach/v1/profiles/'+profile+'/limits');assert.equal(page.error,'invalid_response')
    assert.deepEqual(page.observations,[])
  }
})
test('VPS rejects mismatched units, escaped samples and malformed successes, retaining independent GPU results',async()=>{
  const yesterday=Number(sec('2026-12-02T00:00:00Z')),gpu=Number(sec('2026-12-03T11:55:00Z'))
  for(const vps of [{error:'partial',cpu_usage:{unit:'%',usage:{[yesterday]:0}}},{cpu_usage:{unit:'cores',usage:{[yesterday]:0}}},
    {uptime:{unit:'milliseconds',usage:{[yesterday-1]:12}}},{cpu_usage:{unit:'%',usage:{[yesterday]:101}}},{}]){
    const page=await collectHostingerResourcePage(manifest,creds,['vps/1','gpu/2'],at,{fetcher:async(input)=>
      Response.json(String(input).includes('/vps/')?vps:[{timestamp:gpu,gpu_tflops:0}])})
    assert.equal(page.error,'invalid_response');assert.equal(page.observations.length,1);assert.equal(page.observations[0]?.value,'0')
    assert.equal(page.sources?.find(s=>s.id==='vps/1/hostinger-vps-metrics')?.status,'unavailable')
  }
})
test('missing currency or renewal date creates no financial quote; malformed and partial price lists cannot publish prices',async()=>{
  const list=await listHostingerResources(manifest,creds,at,async(...args)=>!String(args[0]).endsWith('subscriptions')?fetcher(...args):Response.json([
    {...subscriptions[0],currency_code:null},{...subscriptions[0],id:'sub2',next_billing_at:null},{...subscriptions[0],id:'sub3',status:'cancelled'}]))
  assert.ok(!list.observations.some(p=>p.metricId.endsWith('renewal_quote')))
  assert.equal(list.observations.filter(p=>p.metricId.endsWith('subscription_price')).length,2)
  const cat=await collectHostingerAccountReports(manifest,creds,at,{fetcher:async(...args)=>String(args[0]).includes('category=EMAIL')?
    Response.json([{id:'x',category:'DOMAIN',prices:[]}]):fetcher(...args)})
  assert.equal(cat.sources?.find(s=>s.id==='EMAIL/hostinger-catalog')?.error,'invalid_response')
  assert.deepEqual(cat.observations.map(p=>p.value),['12.99','5.99'])
})
test('explicit partial subscription flags cannot retire inventory or publish any schedule beyond final expiry',async()=>{
  for(const extra of [{isIncomplete:true},{isSuccess:false},{hasNextPage:true},
    {expires_at:'2026-12-31T00:00:00Z',next_billing_at:'2027-01-01T00:00:00Z'}]){
    const page=await listHostingerResources(manifest,creds,at,async(...args)=>
      String(args[0]).endsWith('subscriptions')?Response.json([{...subscriptions[0],...extra}]):fetcher(...args))
    assert.equal(page.sources?.find(s=>s.id==='hostinger-subscriptions')?.error,'invalid_response')
    assert.ok(!page.completedResourcePrefixes.includes('subscription/'))
    assert.ok(!page.observations.some(p=>p.metricId==='hostinger.scheduled_renewal_quote'))
    assert.ok(page.resources.some(r=>r.id==='gpu/2'))
  }
})
test('Reach verifies exact native calendar boundaries before converting to milliseconds',async()=>{
  for(const override of [{period_start:'2026-12-01T00:00:00.000000001Z'},{period_end:'2026-12-31T23:59:59.0001Z'}]){
    const page=await collectHostingerResourcePage(manifest,creds,['reach-order/8'],at,{fetcher:async(...args)=>
      String(args[0]).endsWith('/limits')?Response.json({emails:limits,period_start:'2026-12-01T00:00:00Z',period_end:'2026-12-31T23:59:59Z',...override}):fetcher(...args)})
    assert.equal(page.error,'invalid_response');assert.deepEqual(page.observations,[])
  }
})
