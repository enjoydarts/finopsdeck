import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider,syncProviderPage} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const account={provisioningAccountId:'acct-123',keyId:'key',apiKey:'fixture'}
const environment={cloudName:'demo',keyId:'env-key',apiKey:'fixture'}
const now='2026-11-30T12:00:00.000Z',snapshot={kind:'snapshot' as const,observedAt:now}
const cycle=(from_day:string,to_day:string,usage:number)=>({from_day,to_day,usage})
const active=cycle('2026-09-01','2027-08-31',150),closed=cycle('2025-09-01','2026-08-31',900)
const month={...cycle('2026-10-01','2026-10-31',20),breakdown:{storage_image:15},
  product_environment_breakdown:[{cloud_name:'demo',storage_image:10},{cloud_name:'sub',storage_image:5}]}
const report=(cycles:unknown[],monthly_cycles?:unknown[])=>[{plan_name:'ignored',metric_usage:[{metric:'credit',limit:250,cycles,monthly_cycles}]}]
const both=(current:unknown,prior:unknown=[]):typeof fetch=>async(raw,init)=>{
  const u=new URL(String(raw));assert.equal(u.origin,'https://api.cloudinary.com');assert.equal(u.pathname,'/v1_1/provisioning/accounts/acct-123/billing_usage')
  assert.equal(u.searchParams.get('include_prodenv_breakdown'),'true');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('key:fixture'))
  const year=u.searchParams.get('year');assert.ok(year==='2026' || year==='2025')
  const body=year==='2025'?prior:current;return body instanceof Response?body:Response.json(body)
}
test('Cloudinary reads the active account year and archives completed full and nested cycles with their civil end dates',async()=>{
  const page=await syncProviderPage('cloudinary',account,snapshot,both(report([active],[month]),report([closed])))
  assert.equal(page.error,undefined)
  assert.deepEqual(page.observations.map(o=>[o.value,o.resourceId]),[['150','account/credit-cycle/2026-09-01/2027-08-31'],['250','account/credit-cycle/2026-09-01/2027-08-31']])
  const archive=page.historicalObservations!
  assert.ok(archive.some(o=>o.metricId==='cloudinary.credits_used' && o.value==='900' && o.reportedDate===closed.to_day))
  assert.ok(archive.some(o=>o.metricId==='cloudinary.monthly_cycle_credits_used' && o.value==='20' && o.reportedDate===month.to_day))
  assert.ok(archive.some(o=>o.metricId==='cloudinary.monthly_cycle_credit_breakdown' && o.resourceId.includes('/environment/demo/') && o.value==='10'))
  assert.ok([...archive,...page.observations].every(o=>!o.periodStart && !o.periodEnd && !o.currency && !o.resetAt && o.unit==='credits' && o.observedAt===now))
  assert.deepEqual(page.sources?.map(s=>s.id),['billing_usage','billing_usage_previous_year'])
})
test('Cloudinary archives a closed cycle once across both years and keeps a failed annual read independent',async()=>{
  const same=await syncProviderPage('cloudinary',account,snapshot,both(report([closed]),report([closed])))
  assert.equal(same.historicalObservations?.filter(o=>o.metricId==='cloudinary.credits_used').length,1)
  const partial=await syncProviderPage('cloudinary',account,snapshot,both(report([active]),new Response(null,{status:403})))
  assert.equal(partial.observations[0]?.value,'150');assert.equal(partial.sources?.[1]?.status,'unavailable')
  const empty=await syncProviderPage('cloudinary',account,snapshot,both([],[]));assert.deepEqual(empty.observations,[])
  await assert.rejects(syncProviderPage('cloudinary',account,{kind:'history',date:'2026-10-31',observedAt:now},async()=>assert.fail()),{code:'unsupported_cursor'})
})
test('Cloudinary rejects overlapping cycles, out-of-parent months, duplicate environments and partial responses',async()=>{
  for(const bad of [report([active],[cycle('2026-09-01','2026-10-02',4)]),report([active,active]),report([active],[cycle('2026-08-15','2026-09-14',4)]),
    report([{...active,product_environment_breakdown:[{cloud_name:'a',storage_image:1},{cloud_name:'a',storage_image:1}]}]),
    report([cycle('2026-02-30','2026-11-30',3)]),new Response('[]',{status:206,headers:{'content-type':'application/json'}})]){
    const page=await syncProviderPage('cloudinary',account,snapshot,both(bad,report([closed])))
    assert.equal(page.error,'invalid_response');assert.equal(page.observations.length,0)
    assert.ok(page.historicalObservations?.some(o=>o.value==='900'))
  }
})
test('Cloudinary routes only the chosen environment or global provisioning account and retains hourly response quota only on snapshots',async()=>{
  const headers={'x-featureratelimit-limit':'500','x-featureratelimit-remaining':'490','x-featureratelimit-reset':'Mon, 30 Nov 2026 13:00:00 GMT'}
  for(const region of ['us','eu','ap']){
    const page=await syncProviderPage('cloudinary',{...environment,apiRegion:region},snapshot,async raw=>{
      assert.equal(String(raw),'https://api'+(region==='us'?'':'-'+region)+'.cloudinary.com/v1_1/demo/usage')
      return Response.json({storage:{usage:0},date_requested:'2026-11-30T00:00:00Z',last_updated:'2026-11-29'},{headers})
    });assert.equal(page.observations.find(p=>p.metricId==='cloudinary.storage_bytes')?.reportedDate,'2026-11-30');assert.equal(page.sources?.[0]?.id,'admin_usage');assert.ok(page.observations.some(o=>o.metricId==='cloudinary.admin_hourly_requests_remaining' && o.value==='490' && o.resetAt==='2026-11-30T13:00:00.000Z'))
  }
  for(const credentials of [{...account,apiRegion:'eu'},{...environment,apiRegion:'evil'},{...account,cloudName:'x'}])
    await assert.rejects(syncProviderPage('cloudinary',credentials,snapshot,async()=>assert.fail()),{code:'invalid_credentials'})
  const manifest=findProvider('cloudinary')!
  assert.throws(()=>createProviderHttp(manifest,{path:'/v1_1/demo/resources',auth:'cloudinary'},environment,async()=>assert.fail()),{code:'invalid_manifest'})
})

test('Cloudinary uses explicit start years, rejects conflicting periods, and withholds ambiguous billing units',async()=>{
  await assert.rejects(syncProviderPage('cloudinary',account,snapshot,both(report([active]),report([cycle('2025-12-02','2026-10-01',900)]))),{code:'invalid_response'})
  const priorActive=cycle('2025-12-05','2026-12-04',123)
  const activeFound=await syncProviderPage('cloudinary',account,snapshot,both([],report([priorActive])))
  assert.equal(activeFound.observations[0]?.value,'123')
  const terminated=await syncProviderPage('cloudinary',account,snapshot,both(report([cycle('2026-01-15','2026-02-01',26)]),[]))
  assert.deepEqual(terminated.observations,[]);assert.equal(terminated.historicalObservations?.[0]?.value,'26')
  const wrongYear=await syncProviderPage('cloudinary',account,snapshot,both(report([active]),report([cycle('2023-01-01','2023-12-31',999)])))
  assert.equal(wrongYear.error,'invalid_response');assert.deepEqual(wrongYear.historicalObservations,[])
  const fractional=await syncProviderPage('cloudinary',account,snapshot,both(report([{...active,
    breakdown:{image_impressions:932.46,video_seconds:790.21,storage_image:2.15},product_environment_breakdown:[{cloud_name:'env',video_seconds:0}] }],
      [{...month,breakdown:{image_impressions:12,video_seconds:4},product_environment_breakdown:[{cloud_name:'env',image_impressions:0}]}])))
  assert.deepEqual(fractional.observations.filter(o=>o.metricId==='cloudinary.credit_cycle_breakdown').map(o=>[o.value,o.unit]),
    [['2.15','credits']]);assert.ok(!fractional.historicalObservations?.some(o=>o.metricId.endsWith('breakdown')))
})
test('Cloudinary enforces calendar months, distinguishes requested date from update date and keeps today’s limits out of past usage',async()=>{
  const seen:string[]=[]
  const history=(date:string,body:unknown)=>syncProviderPage('cloudinary',environment,{kind:'history',date,observedAt:'2026-05-31T18:00:00Z'},
    async raw=>{seen.push(String(raw));return Response.json(body,{headers:{'x-featureratelimit-limit':'500','x-featureratelimit-remaining':'400','x-featureratelimit-reset':'Sun, 31 May 2026 19:00:00 GMT'}})})
  const before=await history('2026-02-27',{});assert.deepEqual(before.observations,[]);assert.deepEqual(seen,[])
  const page=await history('2026-02-28',{date_requested:'2026-02-28T00:00:00Z',last_updated:'2026-02-27',credits:{usage:4.25,limit:25}})
  assert.equal(page.sources?.[0]?.id,'admin_usage_history');assert.equal(page.observations.length,2)
  assert.ok(page.observations.every(o=>o.reportedDate==='2026-02-28' && !o.periodStart && !o.periodEnd && !o.resetAt));assert.ok(seen[0]?.endsWith('/usage/2026-02-28'))
  for(const bad of [{date_requested:'2026-02-27T23:00:00-02:00',storage:{usage:4}},{date_requested:'2026-02-28T00:00:00Z',last_updated:'2026-03-01',storage:{usage:4}},
    {date_requested:'2026-02-28T00:00:00Z',credits:{usage:'9'}},{date_requested:'2026-02-28T00:00:00Z',credits:{usage:4},next_cursor:'unconfirmed'}]){
    await assert.rejects(history('2026-02-28',bad),{code:'invalid_response'})
  }
})
test('Cloudinary refuses partial or duplicate JSON, preserves provider 420 reset and isolates unauthorized account keys',async()=>{
  for(const resp of [Response.json({storage:{usage:8}},{headers:{'content-range':'rows 1-1/3'}}),
    Response.json({storage:{usage:8}},{headers:{link:'</somewhere>; rel="next"'}}),
    new Response('{"storage":{"usage":3,"usage":7}}',{headers:{'content-type':'application/json'}})]){
    await assert.rejects(syncProviderPage('cloudinary',environment,snapshot,async()=>resp),{code:'invalid_response'})
  }
  await assert.rejects(syncProviderPage('cloudinary',environment,snapshot,async()=>new Response(null,{status:420,headers:{'x-featureratelimit-reset':'Mon, 30 Nov 2026 13:00:00 GMT'}})),
    {code:'rate_limited',retryAt:Date.parse('2026-11-30T13:00:00Z')})
  await assert.rejects(syncProviderPage('cloudinary',account,snapshot,both(new Response(null,{status:403}),new Response(null,{status:403}))),{code:'unauthorized'})
})
