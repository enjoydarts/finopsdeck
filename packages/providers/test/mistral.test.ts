import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory,findProvider} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const now='2026-12-01T09:00:00.000Z', start='2026-11-30T00:00:00.000Z', end='2026-12-01T00:00:00.000Z'
const auth={apiKey:'test-key'}
const dims=['usage_type','billing_metric','billing_group']
const ruleId='aaaaaaaa-aaaa-4000-8000-aaaaaaaaaaaa'
const rule={id:ruleId,scope:'workspace',product:'api',amount:30,used:1.002,currency:'EUR',resets_at:'2027-01-01T00:00:00Z',
  starts_at:'2026-11-20T00:00:00Z',updated_at:'2026-11-20T00:00:00Z',period:'month',period_count:1,anchor:'calendar',
  subject_id:'private-subject',set_by_actor_metadata:{email:'private@example.com'}}
type Fixture=(source:string,page:number,initial:Record<string,unknown>)=>unknown
function fetcher(mutate?:Fixture):typeof fetch {
  return async (input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://api.mistral.ai')
    assert.equal(init?.redirect,'manual')
    const headers=new Headers(init?.headers)
    assert.equal(headers.get('x-api-key'),auth.apiKey)
    assert.equal(headers.has('authorization'),false)
    let payload:Record<string,unknown>, source:string, page=0
    if(url.pathname==='/v1/admin/usage/query'){
      assert.equal(init?.method,'POST')
      assert.equal(url.search,'')
      const body=JSON.parse(String(init?.body))
      assert.equal(body.start,start);assert.equal(body.end,end)
      assert.equal(body.time_bucket,'day');assert.equal(body.include_nb_api_calls,true)
      source=body.group_by?.length?'detail':'total'
      page=body.offset
      const {include_aggregates,...params}=body
      const group={time_bucket:start,billing_metric:'mistral-large',billing_group:'input',usage_type:'chat',value:81,nb_api_calls:3}
      payload={metadata:{query_params:params,has_more:false},groups:source==='detail'?[group]:[{time_bucket:start,nb_api_calls:3}],
        aggregates:include_aggregates?{customer_count:1,total_count:7,total_api_calls:3,total_value:81,usage_type_count:1}:null}
    }else {
      assert.equal(init?.method,'GET')
      source=url.pathname.split('/').at(-1)!
      if(source==='spend-limit')payload={limits:{currency:'EUR',completion:{monthly_limit_reached:false,total_usage:10.1,usage:7,vibe_usage:3.1,usage_limit:20}}}
      else if(source==='rate-limit')payload={requests_per_second:10,tokens_limits_by_model:{'mistral-large':{tokens_per_month:9000,tokens_per_minute:100}}}
      else if(source==='usage'){
        assert.equal(url.searchParams.get('month'),'11');assert.equal(url.searchParams.get('year'),'2026')
        payload={currency:'EUR',start_date:'2026-11-01T00:00:00Z',end_date:end,prices:[{api_zone:'eu',billing_group:'input',billing_metric:'mistral-large',
          event_type:'api_tokens',price:'0.000000012345678901',service_tier:'standard'}]}
      }else {
        assert.equal(source,'spending-limits')
        page=Number(url.searchParams.get('page'))
        assert.equal(url.searchParams.get('page_size'),'100')
        payload={page,page_size:100,total:1,limits:[rule]}
      }
    }
    const response=mutate?.(source,page,payload)??payload
    return response instanceof Response?response:Response.json(response)
  }
}
const collect=(edit?:Fixture)=>collectProviderPage('mistral',auth,now,undefined,fetcher(edit))
test('Mistral retains global throughput from the documented unkeyed rate example',async()=>{
  const result=await collect((s,p,r)=>s==='rate-limit'?{requests_per_second:87,
    tokens_limits_by_model:[{tokens_per_minute:14,tokens_per_month:56}]}:r)
  assert.equal(result.error,undefined)
  assert.equal(result.observations.find(p=>p.metricId==='mistral.requests_per_second_limit')?.value,'87')
  assert.ok(!result.observations.some(p=>p.metricId.startsWith('mistral.tokens_per_')))
})
test('Mistral keeps current overage, all-use limits, monthly prices and daily quantities separate',async()=>{
  const result=await collect()
  assert.equal(result.error,undefined)
  const field=(id:string)=>result.observations.find(p=>p.metricId==='mistral.'+id)
  assert.equal(field('current_spend_against_limit')?.kind,'gauge')
  assert.equal(field('spend_limit_remaining')?.value,'9.9')
  assert.equal(field('spending_limit_used')?.value,'1.002')
  assert.equal(field('spending_limit_amount')?.resetAt,'2027-01-01T00:00:00.000Z')
  assert.equal(field('daily_api_requests')?.value,'3');assert.equal(field('daily_usage_records')?.value,'7')
  assert.equal(field('daily_billing_quantity')?.value,'81')
  assert.equal(field('monthly_metric_unit_price')?.value,'0.000000012345678901')
  assert.equal(field('monthly_metric_unit_price')?.unit,'money_per_unit')
  assert.equal(field('requests_per_second_limit')?.value,'10')
  assert.ok(result.observations.every(p=>p.kind!=='cost'&&!p.costEvidence))
  assert.doesNotMatch(JSON.stringify(result),/private-subject|private@example.com|test-key/)
})
test('Mistral rejects wrong scope, time, pagination and malformed rates independently',async()=>{
  const invalids:Fixture[]=[
    (s,p,row)=>s==='total'?{...row,metadata:{has_more:false,query_params:{...(row.metadata as any).query_params,workspace_ids:['one']}}}:row,
    (s,p,row)=>s==='detail'?{...row,groups:[{...(row.groups as any[])[0],time_bucket:'2026-11-29T00:00:00Z'}]}:row,
    (s,p,row)=>s==='detail'?{...row,metadata:{has_more:true,query_params:(row.metadata as any).query_params},groups:[]}:row,
    (s,p,row)=>s==='rate-limit'?{...row,tokens_limits_by_model:[{tokens_per_minute:2}]}:row,
    (s,p,row)=>s==='spending-limits'?{...row,total:401}:row,
    (s,p,row)=>s==='usage'?{...row,end_date:'2026-10-31T23:59:59Z'}:row
  ]
  for(const change of invalids){
    const result=await collect(change)
    assert.equal(result.error,'invalid_response')
    assert.ok(result.observations.some(p=>p.metricId==='mistral.current_spend_against_limit'))
  }
})
test('Mistral transport confines all admin reads and returns only closed periods in history',async()=>{
  const bad={path:'/v1/admin/users',auth:'x-api-key' as const}
  assert.throws(()=>createProviderHttp(findProvider('mistral')!,bad,auth,fetcher(),undefined,now),{code:'invalid_manifest'})
  const result=await collectProviderHistory('mistral',auth,'2026-11-30',now,fetcher())
  assert.equal(result.error,undefined)
  assert.ok(result.observations.some(p=>p.metricId==='mistral.monthly_metric_unit_price'))
  assert.ok(!result.observations.some(p=>p.kind==='limit'))
})

test('Mistral validates every continuation and retains authoritative daily totals independently',async()=>{
  const paged=(duplicate:boolean,hasMoreForever=false):Fixture=>(s,offset,row)=>{
    if(s!=='detail') return row
    const meta=row.metadata as {query_params:Record<string,unknown>}
    const n=offset===0 || hasMoreForever ? 100 : 1
    const groups=Array.from({length:n},(_,i)=>({time_bucket:start,value:i,nb_api_calls:1,
      billing_group:'input',usage_type:'api_tokens',billing_metric:'model-'+(duplicate ? i : offset+i)}))
    return {...row,metadata:{...meta,has_more:offset===0 || hasMoreForever},groups}
  }
  for(const [duplicate,infinite,expected] of [[false,false,101],[true,false,0],[false,true,0]] as const){
    const offsets:number[]=[]
    const edit=paged(duplicate,infinite)
    const result=await collect((s,offset,row)=>{
      if(s==='detail') offsets.push(offset)
      return edit(s,offset,row)
    })
    assert.deepEqual(offsets,infinite?[0,100,200,300]:[0,100])
    assert.equal(result.error,expected?undefined:'invalid_response')
    assert.equal(result.observations.filter(p=>p.metricId==='mistral.daily_billing_quantity').length,expected)
    assert.equal(result.observations.find(p=>p.metricId==='mistral.daily_api_requests')?.value,'3')
  }
})

test('Mistral preserves default and exempt limit semantics, preserves zero, and validates all rule pages',async()=>{
  const edit:Fixture=(s,page,row)=>{
    if(s!=='spending-limits') return row
    if(page===2) return {...row,total:101,limits:[{...rule,id:'bbbbbbbb-bbbb-4000-bbbb-bbbbbbbbbbbb',
      scope:'api_key',subject_id:null,amount:0,used:null,anchor:'first_use',resets_at:null}]}
    return {...row,total:101,limits:Array.from({length:100},(_,i)=>({...rule,
      id:'00000000-0000-4000-8000-'+String(i).padStart(12,'0'),used:null,amount:null,resets_at:null}))}
  }
  const result=await collect(edit)
  assert.equal(result.error,undefined)
  const rules=result.observations.filter(p=>p.metricId.startsWith('mistral.spending_limit_'))
  assert.deepEqual(rules.map(p=>[p.value,p.resetAt]),[['0',undefined]])
  assert.equal(rules[0]?.resourceId,'limit/api_key/api/bbbbbbbb-bbbb-4000-bbbb-bbbbbbbbbbbb')
  const incomplete=await collect((s,page,row)=>s==='spending-limits' && page===2 ? {...row,total:99} : edit(s,page,row))
  assert.equal(incomplete.error,'invalid_response')
  assert.ok(!incomplete.observations.some(p=>p.metricId.startsWith('mistral.spending_limit_')))
})

test('Mistral ignores nullable amounts and prices and rejects mismatched currency, range and aggregate shapes',async()=>{
  const blank=await collect((s,p,row)=>{
    if(s==='spend-limit') return {limits:{currency:'USD',completion:{monthly_limit_reached:false,total_usage:null,usage_limit:null}}}
    if(s==='usage') return {...row,currency:null}
    return row
  })
  assert.equal(blank.error,undefined)
  assert.ok(!blank.observations.some(p=>['mistral.current_spend_against_limit','mistral.monthly_metric_unit_price'].includes(p.metricId)))
  const invalids:Fixture[]=[
    (s,p,r)=>s==='spend-limit'?{limits:{currency:'JPY',completion:{monthly_limit_reached:true,total_usage:0}}}:r,
    (s,p,r)=>s==='total'?{...r,groups:[{time_bucket:start},{time_bucket:start}]}:r,
    (s,p,r)=>s==='total'?{...r,groups:[{time_bucket:start,nb_api_calls:9}]}:r,
    (s,p,r)=>s==='spending-limits'?{...r,limits:[{...rule,amount:null,used:1}]}:r,
    (s,p,r)=>s==='detail'?{...r,groups:[{time_bucket:'2026-11-30T00:00:00.000000001Z',value:0}]}:r,
    (s,p,r)=>s==='detail'?{...r,metadata:{has_more:false,query_params:{...(r.metadata as any).query_params,group_by:['workspace_id']}}}:r,
    (s,p,r)=>s==='usage'?{...r,prices:[...(r.prices as any[]),...(r.prices as any[])]}:r,
    (s,p,r)=>s==='usage'?{...r,currency:'JPY'}:r,
    (s,p,r)=>s==='rate-limit'?Response.json(r,{status:206}):r,
    (s,p,r)=>s==='rate-limit'?Response.json(r,{headers:{link:'<https://other.invalid>; rel="alternate next"'}}):r
  ]
  for(const edit of invalids) assert.equal((await collect(edit)).error,'invalid_response')
})
