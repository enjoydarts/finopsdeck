import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderPage,collectProviderHistory,discoverConnectionCapabilities,findProvider,providerHistoryFloor} from '../src/index.ts'
import {dataForSeoPageSize} from '../../plugin-sdk/src/dataforseo.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'

const credentials={username:'fixture-login',apiKey:'fixture-secret'}
const now='2026-12-01T12:00:00.000Z',day='2026-11-20'
const state=(path:string[],result:unknown[],data:unknown={})=>({status_code:20000,tasks_count:1,tasks_error:0,cost:0,
  tasks:[{status_code:20000,result_count:result.length,result,path,data,cost:0}]})
const native={login:'fixture-login',timezone:'America/Los_Angeles',money:{total:13.50,balance:-0.5,
  limits:{day:{total:0,total_serp:20,serp:{organic:{live:2}}}},
  statistics:{day:{value:'2026-12-01',total:1,total_serp:1,serp:{organic:{live:1}}}}},
  rates:{statistics:{minute:{value:'2026-12-01 04:00',total:0,serp:{organic:{live:0}}}}},
  price:{serp:{organic:{live:{priority_normal:[{cost_type:'per_request',cost:0.0003},{cost_type:'per_result',cost:0.0004}]}},
    next:{live:[{cost_type:'per_request',cost:0.0003}]}}}}

test('DataForSEO account snapshot preserves source boundaries, configured quotas and prices without reusing the API login',async()=>{
  const page=await collectProviderPage('dataforseo',credentials,now,undefined,async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.href,'https://api.dataforseo.com/v3/appendix/user_data')
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Basic '+btoa('fixture-login:fixture-secret'))
    return Response.json(state(['v3','appendix','user_data'],[native],{api:'appendix',function:'user_data'}))
  })
  assert.equal(new Set(page.resources?.map(resource=>resource.id)).size,11)
  const point=(key:string,id='account')=>page.observations.find(point=>point.metricId==='dataforseo.'+key&&point.resourceId===id)
  assert.equal(point('balance')?.value,'-0.5')
  assert.equal(point('daily_spend')?.kind,'gauge')
  assert.equal(point('daily_spend')?.reportedDate,'2026-12-01')
  assert.equal(point('daily_spend_limit'),undefined)
  assert.equal(point('daily_spend_limit','api/serp')?.value,'20')
  assert.equal(point('daily_spend_limit','api/serp/organic/live')?.value,'2')
  assert.equal(point('minute_requests','api/serp/organic/live')?.value,'0')
  assert.equal(point('base_price_per_result','api/serp/organic/live/priority_normal')?.value,'0.0004')
  assert.equal(point('base_price_per_request','api/serp/next/live')?.value,'0.0003')
  assert.ok(!JSON.stringify(page).includes('fixture-login'))
  assert.deepEqual(await mapCostRecords('dataforseo','sample',page.observations),[])
})

test('DataForSEO historical report verifies the native interval and retains exact fees outside the canonical ledger',async()=>{
  const page=await collectProviderHistory('dataforseo',credentials,day,now,async(input,init)=>{
    const url=new URL(String(input)),task=JSON.parse(String(init?.body))[0]
    assert.equal(url.pathname,'/v3/ai_optimization/id_list')
    assert.deepEqual([task.datetime_from,task.datetime_to,task.include_metadata,task.offset],
      ['2026-11-20 00:00:00 +00:00','2026-11-20 23:59:59 +00:00',false,0])
    assert.equal(init?.method,'POST')
    return Response.json(state(['v3','ai_optimization','id_list'],[{
      id:'01262030-4426-0139-0000-50c0b9a6c886',url:'v3/ai_optimization/model/live',datetime_posted:task.datetime_from,cost:0,
      metadata:{privacy:'never persisted'}
    }],{...task,api:'ai_optimization',function:'id_list'}))
  })
  assert.ok(page.nextCursor)
  assert.deepEqual(page.observations.map(point=>[point.metricId,point.value,point.currency,point.periodEnd]),[
    ['dataforseo.daily_task_count','1',undefined,'2026-11-21T00:00:00.000Z'],
    ['dataforseo.daily_task_reported_cost','0','USD','2026-11-21T00:00:00.000Z']
  ])
  assert.ok(!JSON.stringify(page).includes('never persisted'))
  assert.equal(providerHistoryFloor('dataforseo',Date.parse(now)),'2026-06-02')
})

test('DataForSEO rejects arbitrary authenticated actions and maps documented rate errors',async()=>{
  const m=findProvider('dataforseo')!
  const fetcher:typeof fetch=async()=>assert.fail('unreviewed path')
  assert.throws(()=>createProviderHttp(m,{path:'/v3/serp/google/organic/task_post',auth:'basic',json:()=>({})},credentials,fetcher,undefined,now),
    {code:'invalid_manifest'})
  const page=await collectProviderPage('dataforseo',credentials,now,undefined,async()=>Response.json({status_code:40202}))
  assert.equal(page.error,'rate_limited')
  assert.equal(page.observations.length,0)
  assert.equal(discoverConnectionCapabilities('dataforseo',page).resources,'unknown')
})

test('DataForSEO requires the terminal page and withholds incomplete or ambiguous amounts',async()=>{
  const first=Array.from({length:dataForSeoPageSize},(_,i)=>({id:'01262030-4426-0139-0000-'+String(i).padStart(12,'0'),
    datetime_posted:day+' 00:00:00 +00:00',cost:0.0001}))
  for(const mode of ['complete','empty','missing-fee','duplicate','wrong-date','wrong-family','subscription','saturated']){
    const offsets:number[]=[]
    const page=await collectProviderHistory('dataforseo',credentials,day,now,async(input,init)=>{
      const task=JSON.parse(String(init?.body))[0]
      offsets.push(task.offset)
      if(mode==='subscription') return Response.json({status_code:40204})
      const last={...first[0]!,id:'01262030-4426-0139-0000-000000001000'}
      const rows=mode==='empty'?[]:task.offset===0?first:mode==='duplicate'?[first[0]]:mode==='wrong-date'?
        [{...last,datetime_posted:'2026-11-21 00:00:00 +00:00'}]:mode==='wrong-family'?[{...last,url:'v3/serp/task'}]:
        mode==='missing-fee'?[{...last,cost:null}]:mode==='saturated'?
        first.map((row,index)=>({...row,id:'01262030-4426-0139-0000-'+String(task.offset+index).padStart(12,'0')})):[last]
      return Response.json(state(new URL(String(input)).pathname.slice(1).split('/'),rows,{...task,api:'ai_optimization',function:'id_list'}))
    })
    if(mode==='complete'||mode==='missing-fee'){
      assert.deepEqual(offsets,[0,dataForSeoPageSize])
      assert.deepEqual(page.observations.map(p=>p.value),mode==='complete'?['1001','0.1001']:['1001'])
    }else if(mode==='empty'){
      assert.deepEqual(offsets,[0])
      assert.deepEqual(page.observations.map(p=>p.value),['0'])
    }else{
      assert.deepEqual(page.observations,[])
      if(mode==='saturated'){
        assert.equal(offsets.length,8)
        assert.equal(page.error,'upstream_error')
      }else if(mode==='subscription'){
        assert.equal(discoverConnectionCapabilities('dataforseo',page,'history').historicalUsage,'plan_required')
      }else assert.equal(page.error,'invalid_response')
    }
  }
})
