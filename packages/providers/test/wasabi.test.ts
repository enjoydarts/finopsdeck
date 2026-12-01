import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'

const keys={accessKeyId:'fixture-access',secretAccessKey:'fixture-secret'}
const now='2026-11-19T12:00:00.000Z'
const period={StartTime:'2026-11-18T00:00:00Z',EndTime:'2026-11-19T00:00:00Z',CreateTime:'2026-11-19T03:00:00Z'}
const account={...period,AcctNum:123,UtilizationNum:88,RawStorageSizeBytes:700}
const bucket=(id:number)=>({...period,AcctNum:123,BucketNum:id,BucketUtilizationNum:id+1000,
  Bucket:'private-name',Region:'us-east-1',RawStorageSizeBytes:'9007199254740993',NumAPICalls:0})
const envelope=(Records:unknown[],page=0,count=Records.length,pages=Math.ceil(count/100))=>({
  Records,PageInfo:{PageNum:page,PageSize:100,RecordCount:count,PageCount:pages}
})
type Route=(page:number)=>unknown
function api(accountRoute:Route,bucketRoute:Route) {
  const calls:string[]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://stats.wasabisys.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('Authorization'),'fixture-access:fixture-secret')
    const bucket=url.pathname==='/v1/standalone/utilizations/bucket'
    assert.ok(bucket||url.pathname==='/v1/standalone/utilizations')
    const page=Number(url.searchParams.get('pageNum'))
    assert.deepEqual([...url.searchParams],[
      ['pageNum',String(page)],['pageSize','100'],['from','2026-11-18'],['to','2026-11-19']
    ])
    calls.push((bucket?'bucket/':'account/')+page)
    const result=(bucket?bucketRoute:accountRoute)(page)
    return result instanceof Response?result:Response.json(result)
  }
  return {fetcher,calls}
}

test('Wasabi reads exact standalone account and bucket units at distinct scopes in snapshots and historical pulls',async()=>{
  for(const history of [false,true]){
    const {fetcher,calls}=api(()=>envelope([account]),p=>p===0?[bucket(17)]:[])
    const result=history?await collectProviderHistory('wasabi',keys,'2026-11-18',now,fetcher):
      await collectProviderPage('wasabi',keys,now,undefined,fetcher)
    assert.equal(result.error,undefined)
    assert.deepEqual(calls.sort(),['account/0','bucket/0','bucket/1'])
    assert.deepEqual(result.sources?.map(s=>[s.id,s.status]),[['wasabi-account-stats','available'],['wasabi-bucket-stats','available']])
    assert.deepEqual(result.observations.map(p=>[p.metricId,p.value,p.unit,p.resourceId,p.coverage]),[
      ['wasabi.daily_stored_bytes','700','bytes','account','account'],
      ['wasabi.daily_bucket_stored_bytes','9007199254740993','bytes','bucket/123/17','resource'],
      ['wasabi.daily_bucket_api_requests','0','requests','bucket/123/17','resource']
    ])
    assert.ok(result.observations.every(p=>p.periodStart==='2026-11-18T00:00:00.000Z'&&p.periodEnd==='2026-11-19T00:00:00.000Z'&&
      p.providerUpdatedAt==='2026-11-19T03:00:00.000Z'&&!p.currency&&!p.costEvidence))
    assert.ok(!JSON.stringify(result).includes('private-name'))
  }
})

test('Wasabi reconciles first-page counts, zero continuation counts, and bounded bare array subsets',async()=>{
  const full=Array.from({length:100},(_,i)=>bucket(i+1))
  const pages:Route[]=[
    p=>p===0?envelope(full,0,101,2):envelope([bucket(101)],1,0,0),
    p=>p===0?full:p===1?[bucket(101)]:[]
  ]
  for(const route of pages){
    const {fetcher,calls}=api(()=>envelope([]),route)
    const r=await collectProviderPage('wasabi',keys,now,undefined,fetcher)
    assert.equal(r.error,undefined)
    assert.equal(r.observations.length,202)
    assert.deepEqual(calls.sort(),route===pages[0]?['account/0','bucket/0','bucket/1']:['account/0','bucket/0','bucket/1','bucket/2'])
  }
  const malformed:Route[]=[
    ()=>envelope(full,0,401,5),p=>p===0?envelope(full,0,101,2):envelope([],1,0,0),
    p=>p===0?envelope(full,0,101,2):envelope([bucket(101)],1,1,1),
    p=>p===0?envelope(full,0,101,2):[bucket(101)],
    p=>p===0?full:[bucket(100)],()=>[bucket(1),{...bucket(2),AcctNum:7}],
    ()=>[bucket(1),{...bucket(2),BucketUtilizationNum:1001}],
    p=>Array.from({length:100},(_,i)=>bucket(100*p+i+1))
  ]
  for(const route of malformed){
    const {fetcher,calls}=api(()=>envelope([account]),route)
    const r=await collectProviderPage('wasabi',keys,now,undefined,fetcher)
    assert.equal(r.error,'invalid_response')
    assert.deepEqual(r.observations.map(p=>p.metricId),['wasabi.daily_stored_bytes'])
    assert.ok(calls.length<=5)
  }
})

test('Wasabi rejects contradictory account metadata, mixed ownership, invalid daily intervals and future publication',async()=>{
  const invalid=[
    envelope([account],0,1,0),{...envelope([account]),PageInfo:{PageNum:0,PageSize:1,RecordCount:1,PageCount:1}},
    {...envelope([account]),error:'partial'},envelope([{...account,AcctNum:null}]),
    envelope([{...account,CreateTime:'2026-11-19T12:00:01Z'}]),envelope([{...account,RawStorageSizeBytes:-1}]),
    envelope([{...account,CreateTime:'2026-11-19T12:00:00.000001Z'}]),
    envelope([{...account,BucketNum:17}]),
    envelope([{...account,StartTime:'2026-10-15T00:00:00Z',EndTime:'2026-11-16T00:00:00Z'}]),
    envelope([account,{...account,UtilizationNum:89,AcctNum:124,StartTime:'2026-11-17T00:00:00Z',EndTime:period.StartTime}]),
    envelope([{...account,StartTime:'2026-11-18T00:00:00.0000001Z'}]),
    envelope([account,{...account,UtilizationNum:89}])
  ]
  for(const payload of invalid){
    const {fetcher}=api(()=>payload,p=>p===0?[bucket(17)]:[])
    const r=await collectProviderHistory('wasabi',keys,'2026-11-18',now,fetcher)
    assert.equal(r.error,'invalid_response')
    assert.ok(r.observations.length===2&&r.observations.every(p=>p.coverage==='resource'))
  }
})

test('Wasabi withholds bucket rows conflicting with the account but accepts a standalone bucket permission',async()=>{
  const reading=(acct:number)=>api(()=>envelope([account]),p=>p===0?[{...bucket(17),AcctNum:acct}]:[]).fetcher
  const mismatch=await collectProviderPage('wasabi',keys,now,undefined,reading(999))
  assert.deepEqual(mismatch.observations.map(o=>o.coverage),['account'])
  assert.deepEqual(mismatch.sources?.[1],{id:'wasabi-bucket-stats',status:'unavailable',error:'invalid_response'})
  assert.ok(!mismatch.refreshMetricIds?.some(id=>id.startsWith('wasabi.daily_bucket_')))
  const permitted=api(()=>new Response(null,{status:403}),p=>p===0?[bucket(17)]:[])
  const result=await collectProviderPage('wasabi',keys,now,undefined,permitted.fetcher)
  assert.equal(result.sources?.[0]?.status,'unavailable')
  assert.equal(result.sources?.[1]?.status,'available')
  assert.equal(result.observations.length,2)
})

test('Wasabi strictly validates native object counts, retained bytes, daily reads and writes at both scopes',async()=>{
  const meters={NumBillableObjects:3,NumBillableDeletedObjects:0,MetadataStorageSizeBytes:617,
    OrphanedStorageSizeBytes:21,StorageWroteBytes:'9007199254740993000',StorageReadBytes:7}
  const {fetcher}=api(()=>envelope([{...account,...meters,MinStorageChargeBytes:876}]),
    p=>p===0?[{...bucket(17),...meters}]:[])
  const r=await collectProviderPage('wasabi',keys,now,undefined,fetcher)
  for(const prefix of ['wasabi.daily_','wasabi.daily_bucket_']){
    for(const [suffix,n,unit,kind] of [
      ['billable_objects','3','count','gauge'],['billable_deleted_objects','0','count','gauge'],
      ['metadata_storage_bytes','617','bytes','gauge'],['orphaned_storage_bytes','21','bytes','gauge'],
      ['storage_written_bytes','9007199254740993000','bytes','period_total'],['storage_read_bytes','7','bytes','period_total']
    ]){
      const value=r.observations.find(o=>o.metricId===prefix+suffix)
      assert.deepEqual(value&&[value.value,value.unit,value.kind],[n,unit,kind])
    }
  }
  const minimum=r.observations.filter(o=>o.metricId.endsWith('minimum_storage_charge_bytes'))
  assert.deepEqual(minimum.map(o=>[o.value,o.coverage,o.unit,o.kind]),[['876','account','bytes','gauge']])
  for(const suspect of [{error:'partial result'},{Errors:[]},{has_more:true},{NextToken:'token'},{partial:true}]){
    const input=api(()=>envelope([{...account,...suspect}]),p=>p===0?[{...bucket(17),...suspect}]:[])
    await assert.rejects(collectProviderPage('wasabi',keys,now,undefined,input.fetcher),{code:'invalid_response'})
  }
})

test('Wasabi proves documented extra empty boundary page before exposing bucket records',async()=>{
  const full=Array.from({length:100},(_,i)=>bucket(i+1))
  const {fetcher,calls}=api(()=>envelope([]),p=>p===0?envelope(full,0,100,2):envelope([],1,0,0))
  const r=await collectProviderPage('wasabi',keys,now,undefined,fetcher)
  assert.equal(r.error,undefined)
  assert.equal(r.observations.length,200)
  assert.deepEqual(calls.sort(),['account/0','bucket/0','bucket/1'])
})

test('Wasabi continues a short bare page until reaching the explicit empty terminal page',async()=>{
  const {fetcher,calls}=api(()=>envelope([account]),p=>p<2?[bucket(30+p)]:[])
  const result=await collectProviderPage('wasabi',keys,now,undefined,fetcher)
  assert.deepEqual(calls.sort(),['account/0','bucket/0','bucket/1','bucket/2'])
  assert.deepEqual([...new Set(result.observations.map(o=>o.resourceId))],['account','bucket/123/30','bucket/123/31'])
})

test('Wasabi separates source permission, protocol and empty-day outcomes',async()=>{
  for(const [status,headers,expected] of [[403,{},'unauthorized'],[206,{},'invalid_response'],
    [200,{Link:'</page>; rel="prev next"'},'invalid_response']] as const){
    const {fetcher}=api(()=>envelope([account]),()=>Response.json([bucket(7)],{status,headers}))
    const r=await collectProviderPage('wasabi',keys,now,undefined,fetcher)
    assert.equal(r.observations.length,1)
    assert.deepEqual(r.sources?.[1],{id:'wasabi-bucket-stats',status:'unavailable',error:expected})
  }
  const {fetcher}=api(()=>envelope([]),()=>[])
  const r=await collectProviderPage('wasabi',keys,now,undefined,fetcher)
  assert.deepEqual(r.sources?.map(s=>s.status),['no_data','no_data'])
  assert.deepEqual(r.observations,[])
})
