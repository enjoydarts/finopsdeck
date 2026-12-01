import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {collectProviderHistory,collectProviderPage,findProvider} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const at='2026-11-30T12:00:00.000Z',credentials={apiKey:'synthetic-civo'}
const region={code:'NYC1',default:true,out_of_capacity:false}
const size={name:'g3.xsmall',cpu_cores:1,ram_mb:1024,disk_gb:25,selectable:true}
const quota={instance_count_usage:0,instance_count_limit:16,cpu_core_usage:3,cpu_core_limit:10,
  subnet_count_usage:1,subnet_count_limit:8,clusters_lifetime_count:6,clusters_current_count:4,database_ram_mb_usage:0,database_ram_mb_limit:2560}
function read(fn:(url:URL)=>Response|unknown):typeof fetch {
  return async (input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://api.civo.com')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic-civo')
    const result=fn(url)
    return result instanceof Response?result:Response.json(result)
  }
}

test('Civo reads account quota once and attributes dated hours and volume capacity to native resources',async()=>{
  const calls:string[]=[]
  const page=await collectProviderPage('civo',credentials,at,undefined,read(url=>{
    calls.push(url.pathname)
    if(url.pathname==='/v2/quota')return quota
    if(url.pathname==='/v2/regions')return [region,{...region,code:'LON1',default:false}]
    if(url.pathname==='/v2/sizes')return [size]
    const from=url.searchParams.get('from'),to=url.searchParams.get('to')
    assert.equal(url.pathname,'/v2/charges')
    assert.ok(from==='2026-11-29T00:00:00.000Z'&&to==='2026-11-30T00:00:00.000Z'||
      from==='2026-11-01T00:00:00.000Z'&&to===at)
    return [{code:'instance-g3.xsmall',product_id:'sample-server',from,to,num_hours:2,size_gb:null,region:'NYC1'},
      {code:'volume',product_id:'sample-volume',from,to,num_hours:0,size_gb:25,region:'LON1'}]
  }))
  assert.equal(calls.length,5)
  assert.equal(calls.filter(p=>p==='/v2/quota').length,1)
  const get=(metric:string,id:string)=>page.observations.find(point=>point.metricId==='civo.'+metric&&point.resourceId===id)
  assert.equal(get('instances_used','account')?.value,'0')
  assert.equal(get('subnets_limit','account')?.value,'8')
  assert.equal(get('clusters_lifetime_count','account')?.kind,'counter')
  assert.equal(get('database_memory_mb_used','account')?.unit,'megabytes')
  assert.equal(get('daily_reported_usage_hours','region/NYC1/charge/instance-g3.xsmall/sample-server')?.value,'2')
  assert.equal(get('daily_reported_usage_hours','region/LON1/charge/volume/sample-volume')?.value,'0')
  assert.equal(get('daily_peak_volume_size_gb','region/LON1/charge/volume/sample-volume')?.value,'25')
  assert.equal(get('month_to_date_reported_usage_hours','region/NYC1/charge/instance-g3.xsmall/sample-server')?.periodEnd,at)
  assert.equal(get('size_memory_mb','size/g3.xsmall')?.unit,'megabytes')
  assert.deepEqual(await mapCostRecords('civo','sample',page.observations),[])
})

test('Civo history uses one closed UTC day and preserves absence, gaps, and signed offset timestamps',async()=>{
  const load=(mode:'valid'|'duplicate'|'outside'|'missing'|'empty'|'partial'|'continued'|'nano'|'vm-size'|'resize-overlap'|'resize-disjoint')=>
    collectProviderHistory('civo',credentials,'2026-10-08',at,read(url=>{
      assert.equal(url.pathname,'/v2/charges')
      assert.equal(url.searchParams.get('from'),'2026-10-08T00:00:00.000Z')
      assert.equal(url.searchParams.get('to'),'2026-10-09T00:00:00.000Z')
      const row={code:'volume',product_id:'sample-volume',region:'NYC1',num_hours:2,size_gb:25,
        from:'2026-10-08T01:00:00+01:00',to:'2026-10-08T02:00:00+01:00'}
      if(mode==='duplicate')return [row,row]
      if(mode==='outside')return [{...row,from:'2026-10-07T23:59:59Z'}]
      if(mode==='missing')return [{...row,num_hours:undefined}]
      if(mode==='empty')return []
      if(mode==='partial')return Response.json([row],{status:206})
      if(mode==='continued')return Response.json([],{headers:{'x-next-page':'2'}})
      if(mode==='nano')return [{...row,to:'2026-10-09T00:00:00.000000001Z'}]
      if(mode==='vm-size')return [{...row,code:'instance-g3.xsmall',size_gb:200}]
      if(mode==='resize-overlap')return [{...row,code:'instance-g3.xsmall'},{...row,code:'instance-g3.medium'}]
      if(mode==='resize-disjoint')return [{...row,code:'instance-g3.xsmall'},
        {...row,code:'instance-g3.medium',from:'2026-10-08T06:00:00Z',to:'2026-10-08T07:00:00Z'}]
      return [row,{...row,from:'2026-10-08T06:00:00Z',to:'2026-10-08T07:00:00Z',num_hours:1,size_gb:30}]
    }))
  const points=(await load('valid')).observations
  assert.equal(points.find(p=>p.metricId==='civo.daily_reported_usage_hours')?.value,'3')
  assert.equal(points.find(p=>p.metricId==='civo.daily_peak_volume_size_gb')?.value,'30')
  assert.deepEqual((await load('empty')).observations.map(p=>[p.metricId,p.value]),[['civo.daily_metered_resource_count','0']])
  assert.ok(!(await load('vm-size')).observations.some(p=>p.metricId.endsWith('_volume_size_gb')))
  assert.equal((await load('resize-disjoint')).observations.filter(p=>p.metricId.endsWith('_reported_usage_hours')).length,2)
  for(const mode of ['duplicate','outside','missing','partial','continued','nano','resize-overlap'] as const)await assert.rejects(load(mode),{code:'invalid_response'})
})

test('Civo source permissions, rate limits and transport boundaries stay independent',async()=>{
  const page=await collectProviderPage('civo',credentials,at,undefined,read(url=>{
    if(url.pathname==='/v2/quota')return quota
    if(url.pathname==='/v2/regions')return [{...region,isIncomplete:true}]
    if(url.pathname==='/v2/sizes')return new Response(null,{status:403})
    return new Response(null,{status:429,headers:{'retry-after':'30'}})
  }))
  assert.ok(page.observations.some(p=>p.metricId==='civo.instances_used'))
  assert.ok(!page.observations.some(p=>p.resourceId.startsWith('region/')))
  assert.equal(page.error,'rate_limited')
  assert.ok(page.retryAt)
  const manifest=findProvider('civo')!
  assert.throws(()=>createProviderHttp(manifest,{auth:'bearer',path:'/v2/charges?region=NYC1'},credentials,async()=>assert.fail()),{code:'invalid_manifest'})
})

test('Civo begins a new month with the complete previous day and no zero-length month request',async()=>{
  const page=await collectProviderPage('civo',credentials,'2026-12-01T00:00:00Z',undefined,read(url=>{
    if(url.pathname==='/v2/quota')return quota
    if(url.pathname==='/v2/charges')assert.equal(url.searchParams.get('from'),'2026-11-30T00:00:00.000Z')
    return []
  }))
  assert.equal(page.error,undefined)
  assert.equal(page.observations.find(p=>p.metricId==='civo.daily_metered_resource_count')?.value,'0')
  assert.ok(!page.sources?.some(s=>s.id==='civo-month-to-date-charges'))
})
