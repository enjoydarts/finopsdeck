import {test} from 'node:test'
import assert from 'node:assert/strict'
import {findProvider} from '../src/catalog.ts'
import {collectAlgoliaPage} from '../algolia/adapter.ts'
import {algoliaCoreSelector,algoliaSupplementalSelector,algoliaHistoryFloor} from '../algolia/definition.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const manifest=findProvider('algolia')!,credentials={applicationId:'FIXTUREAPP',apiKey:'usage-key'}
const at='2026-12-01T19:00:00.000Z',start='2026-11-30T00:00:00.000Z',end='2026-12-01T00:00:00.000Z'
const bucket=(v:unknown,t=Date.parse(start))=>[{t,v}]
const http=(core:unknown,extra:unknown,day=start):typeof fetch=>async(input,init)=>{
  const u=new URL(String(input))
  assert.equal(u.origin,'https://usage.algolia.com')
  assert.equal(init?.method,'GET')
  assert.equal(init?.redirect,'manual')
  assert.equal(new Headers(init?.headers).get('x-algolia-api-key'),'usage-key')
  assert.equal(new Headers(init?.headers).get('x-algolia-application-id'),'FIXTUREAPP')
  assert.equal(u.searchParams.get('granularity'),'daily')
  assert.equal(u.searchParams.get('startDate'),day)
  assert.equal(u.searchParams.get('endDate'),new Date(Date.parse(day)+86400000-1).toISOString())
  const data=u.pathname==='/1/usage/'+algoliaCoreSelector?core:u.pathname==='/1/usage/'+algoliaSupplementalSelector?extra:assert.fail('unexpected route')
  return data instanceof Response?data:Response.json(data)
}
test('Algolia preserves API quantities, separate server/region peaks and documented request subtraction',async()=>{
  const page=await collectAlgoliaPage(manifest,credentials,at,http({
    total_search_requests:bucket(4),querysuggestions_total_search_requests:bucket(1),records:bucket(0)
  },{queries_operations:bucket(9),get_settings_operations:bucket(1),region_max_qps:bucket({eu:6}),max_qps:bucket({'c4-fr-1':3}),
    total_max_qps:bucket(5),total_used_search_capacity:bucket(0),avg_processing_time:bucket(1.25)}))
  assert.equal(page.error,undefined)
  const lookup=(id:string,scope='application/FIXTUREAPP')=>page.observations.find(o=>o.metricId==='algolia.'+id&&o.resourceId===scope)
  assert.equal(lookup('daily_billed_search_requests')?.value,'3')
  assert.equal(lookup('daily_records')?.value,'0')
  assert.equal(lookup('daily_operation_count','application/FIXTUREAPP/operation/queries')?.value,'9')
  assert.equal(lookup('daily_peak_qps','application/FIXTUREAPP/region/eu')?.value,'6')
  assert.equal(lookup('daily_peak_qps','application/FIXTUREAPP/server/c4-fr-1')?.value,'3')
  assert.equal(lookup('daily_peak_qps')?.value,'5')
  assert.equal(lookup('daily_average_processing_time')?.value,'1.25')
  assert.ok(page.observations.every(o=>o.periodStart===start&&o.periodEnd===end&&o.reportedDate==='2026-11-30'))
  assert.deepEqual(await mapCostRecords('algolia','fixture',page.observations),[])
})
test('Algolia independently recognizes empty sources and rejects malformed or mismatched daily buckets',async()=>{
  const empty=await collectAlgoliaPage(manifest,credentials,at,http({},{}))
  assert.deepEqual(empty.observations,[])
  assert.ok(empty.sources?.every(s=>s.status==='no_data'))
  for(const bad of [{records:bucket('0')},{records:bucket(1.5)},{records:bucket(1,Date.parse(start)+60000)},
    {records:[...bucket(1),...bucket(1)]},{total_search_requests:bucket(1),querysuggestions_total_search_requests:bucket(2)},{status:403,message:'Denied'}]){
    const page=await collectAlgoliaPage(manifest,credentials,at,http(bad,{insights_operations:bucket(0)}))
    assert.equal(page.error,'invalid_response')
    assert.deepEqual(page.observations.map(o=>o.metricId),['algolia.daily_insights_operations'])
  }
  const denied=await collectAlgoliaPage(manifest,credentials,at,http({records:bucket(5)},new Response(null,{status:403})))
  assert.equal(denied.sources?.find(s=>s.id==='algolia-operation-and-capacity')?.status,'unavailable')
  assert.equal(denied.observations.length,1)
})
test('Algolia accepts an index-only listIndexes grant, validates stable paging and stores opaque resource IDs',async()=>{
  const items=(offset:number,count:number)=>Array.from({length:count},(_,i)=>({name:'fixture-index-'+(offset+i),entries:12,dataSize:500,fileSize:700,
    lastBuildTimeS:3,numberOfPendingTasks:0,pendingTask:false,replicas:[],abTest:{customSearchParameters:'private-payload'}}))
  const run=(change:(p:number)=>unknown)=>collectAlgoliaPage(manifest,{applicationId:'FIXTUREAPP',indexApiKey:'list-only'},at,async(input,init)=>{
    const url=new URL(String(input)),p=Number(url.searchParams.get('page'))
    assert.equal(url.origin,'https://fixtureapp.algolia.net');assert.equal(url.pathname,'/1/indexes')
    assert.equal(url.searchParams.get('hitsPerPage'),'100');assert.equal(new Headers(init?.headers).get('x-algolia-api-key'),'list-only')
    return Response.json(change(p))
  })
  const response=await run(p=>({items:p?items(100,1):items(0,100),nbPages:2}))
  assert.equal(response.observations.find(o=>o.metricId==='algolia.visible_indices')?.value,'101')
  assert.equal(response.resources?.length,101)
  assert.ok(response.resources?.every(r=>/^index\/[a-f0-9]{64}$/.test(r.id)))
  assert.equal(response.resources?.[0]?.name,'fixture-index-0')
  assert.ok(!JSON.stringify(response).includes('private-payload'))
  assert.deepEqual(response.completedResourcePrefixes,['index/'])
  for(const bad of [p=>({items:p?items(0,1):items(0,100),nbPages:2}),p=>({items:p?items(100,1):items(0,100),nbPages:p?1:2}),()=>({items:[],nbPages:13})]){
    await assert.rejects(run(bad))
  }
})
test('Algolia clips the 42-month retention window at UTC month ends and preserves exact historical days',async()=>{
  assert.equal(algoliaHistoryFloor(Date.parse('2026-12-01T08:00:00Z')),'2023-06-01')
  assert.equal(algoliaHistoryFloor(Date.parse('2027-08-31T23:59:59Z')),'2024-02-29')
  assert.equal(algoliaHistoryFloor(Date.parse('2026-08-31T00:00:00Z')),'2023-02-28')
  const old='2026-11-20T00:00:00.000Z',clock='2026-12-01T19:00:01.000Z'
  const page=await collectAlgoliaPage(manifest,{...credentials,indexApiKey:'list-only'},at,
    http({records:bucket(7,Date.parse(old))},{},old),undefined,old.slice(0,10),()=>clock)
  assert.deepEqual(page.observations.map(p=>[p.value,p.periodStart,p.observedAt]),[['7',old,clock]])
  const skip=await collectAlgoliaPage(manifest,credentials,at,async()=>assert.fail('unexpected expired-day call'),undefined,'2023-05-31')
  assert.deepEqual(skip.observations,[])
  await assert.rejects(collectAlgoliaPage(manifest,credentials,at,async()=>assert.fail(),undefined,'2026-12-01'),{code:'invalid_timestamp'})
})
test('Algolia isolates exact twelve-page inventory, suppresses credential-like labels and reports retriable rate limits',async()=>{
  const pages:number[]=[],creds={...credentials,indexApiKey:'independent-key'}
  const combined:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    if(url.origin==='https://usage.algolia.com')return http({records:bucket(0)},new Response(null,{status:429,headers:{'retry-after':'60'}}))(input,init)
    assert.equal(url.origin,'https://fixtureapp.algolia.net');assert.equal(new Headers(init?.headers).get('x-algolia-api-key'),creds.indexApiKey)
    const page=Number(url.searchParams.get('page'));pages.push(page)
    return Response.json({nbPages:12,items:Array.from({length:100},(_,i)=>({
      name:page===0&&i===0?'sk-live-credentiallike':page===0&&i===1?'example@example.invalid':'inventory-'+page+'-'+i,
      entries:0,pendingTask:false
    }))})
  }
  const page=await collectAlgoliaPage(manifest,creds,at,combined)
  assert.equal(page.error,'rate_limited');assert.ok(page.retryAt)
  assert.deepEqual(pages,Array.from({length:12},(_,i)=>i))
  assert.equal(page.resources?.length,1200)
  assert.ok(!JSON.stringify(page).includes('sk-live-credentiallike')&&!JSON.stringify(page).includes('example@example.invalid'))
  assert.equal(page.observations.find(p=>p.metricId==='algolia.visible_indices')?.value,'1200')
  assert.ok(page.observations.some(p=>p.metricId==='algolia.daily_records'))
  await assert.rejects(collectAlgoliaPage(manifest,{...credentials,indexApiKey:credentials.apiKey},at,async()=>assert.fail()),{code:'invalid_credentials'})
})
