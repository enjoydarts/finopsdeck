import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'
import {mapProviderQuotaWindows} from '../src/quota-mapping.ts'

const now='2026-12-01T10:00:00.000Z', day='2026-11-30'
const key='sk-nano-12345678-1234-4321-abc0-123456789012'
const management='sk-nano-mgmt-fixture-read'
const totals={requests:1,costUsd:0.2,refundedUsd:0.3,netCostUsd:0,inputTokens:12,outputTokens:4,reasoningTokens:2,totalTokens:16}
const usage={object:'usage',scope:'current_key',apiKey:{id:123},from:day,to:day,timezone:'UTC',groupBy:'day,model',asOf:now,
  source:{rollupDays:[],liveDays:[day],missingRollupDays:[day]},totals,byDay:[{date:day,...totals}],
  byModel:[{model:'A / B',...totals}],byDayModel:[{model:'A / B',date:day,...totals}]}
const quota={active:true,state:'grace',limits:{dailyImages:null,dailyInputTokens:100,weeklyInputTokens:null},
  dailyImages:null,weeklyInputTokens:null,dailyInputTokens:{used:0,remaining:100,resetAt:1796169600000},
  period:{currentPeriodEnd:'2026-12-23T12:00:00Z'}}
const limitRow={object:'api_key',id:'123',status:'active',name:'private@example.test',allowed_ips:['127.0.0.1'],
  daily_rpd_limit:0,weekly_request_limit:null,monthly_request_limit:2,daily_usd_limit:0.0123,weekly_usd_limit:null,monthly_usd_limit:null,
  daily_input_token_limit:null,weekly_input_token_limit:null,monthly_input_token_limit:null,
  daily_subscription_input_token_limit:null,weekly_subscription_input_token_limit:null,monthly_subscription_input_token_limit:null}
function history(body:unknown,token=key,headers?:HeadersInit){
  return collectProviderHistory('nanogpt',{apiKey:token},day,now,async(input,init)=>{
    const u=new URL(String(input))
    assert.equal(u.origin+u.pathname,'https://api.nano-gpt.com/api/v1/usage')
    assert.deepEqual(Object.fromEntries(u.searchParams),{from:day,to:day,group_by:'day,model'})
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+token)
    assert.equal(init?.redirect,'manual')
    return Response.json(body,{headers})
  })
}
test('NanoGPT closed-day key usage preserves native refund ceiling, UTC period, key identity and independent model detail',async()=>{
  const p=await history(usage)
  const net=p.observations.find(v=>v.metricId==='nanogpt.daily_key_net_cost')!
  assert.deepEqual([net.value,net.currency,net.resourceId,net.coverage,net.periodStart,net.periodEnd,net.reportedDate],
    ['0','USD','key/123','resource',day+'T00:00:00.000Z','2026-12-01T00:00:00.000Z',day])
  assert.match(net.costEvidence!.billingAccountId!,/^key\/[a-f0-9]{64}$/)
  assert.equal(p.observations.find(v=>v.metricId==='nanogpt.daily_model_reasoning_tokens')?.resourceId,'key/123/model/A%20%2F%20B')
  assert.equal(p.observations.filter(v=>v.kind==='cost').length,1)
  assert.equal(p.observations.find(v=>v.metricId==='nanogpt.daily_key_refunded_usd')?.value,'0.3')
  assert.equal(p.sources?.find(s=>s.id==='nanogpt-key-usage')?.status,'available')
})
test('NanoGPT daily evidence rejects unbound dates, duplicate buckets, missing coverage and implicit zero',async()=>{
  for(const payload of [{...usage,from:'2026-11-29'},{...usage,scope:'account'},{...usage,apiKey:{id:'123'}},
    {...usage,source:{rollupDays:[],liveDays:[],missingRollupDays:[]}},{...usage,totals:{...totals,netCostUsd:0.1}},
    {...usage,byDay:[...usage.byDay,...usage.byDay]},{...usage,totals:{...totals,requests:null}},{...usage,isIncomplete:true}]){
    await assert.rejects(history(payload),{code:'invalid_response'})
  }
  await assert.rejects(history(usage,key,{link:'<https://example.test>; rel="next"'}),{code:'invalid_response'})
  const invalidDetail=await history({...usage,byDayModel:[...usage.byDayModel,...usage.byDayModel]})
  assert.equal(invalidDetail.observations.filter(o=>o.kind==='cost').length,1)
  assert.equal(invalidDetail.sources?.find(s=>s.id==='nanogpt-key-model-usage')?.status,'unavailable')
})
test('NanoGPT management token reads only personal quotas and read-only configured API key caps',async()=>{
  const seen:string[]=[]
  const p=await collectProviderPage('nanogpt',{apiKey:management},now,undefined,async(input,init)=>{
    const u=new URL(String(input));assert.equal(u.origin,'https://nano-gpt.com');assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+management);seen.push(u.pathname)
    return Response.json(u.pathname.endsWith('/api-keys')?{data:[limitRow]}:quota)
  })
  assert.deepEqual(seen.sort(),['/api/management/v1/api-keys','/api/management/v1/subscription/usage'])
  assert.ok(!JSON.stringify(p).includes('private@example.test')&&!JSON.stringify(p).includes('127.0.0.1'))
  const cap=p.observations.find(o=>o.metricId==='nanogpt.key_daily_requests_limit')!
  assert.deepEqual([cap.value,cap.resourceId,cap.periodStart,cap.resetAt],['0','key/123','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z'])
  assert.equal(p.observations.find(o=>o.metricId==='nanogpt.key_weekly_requests_limit')?.quotaLimitKind,'unlimited')
  assert.equal(p.observations.find(o=>o.metricId==='nanogpt.key_daily_usd_limit')?.currency,'USD')
  const windows=mapProviderQuotaWindows('nanogpt','fixture',p.observations)
  const window=(name:string)=>windows.find(w=>w.metricKey==='nanogpt.'+name)
  assert.deepEqual([window('key_daily_requests_limit')?.limit,window('key_daily_requests_limit')?.used,
    window('key_daily_requests_limit')?.limitKind],['0',null,'finite'])
  const week=window('key_weekly_requests_limit')
  assert.deepEqual([week?.limit,week?.used,week?.limitKind,week?.windowCadence,week?.windowStart,week?.windowEnd],
    [null,null,'unlimited','week','2026-11-30T00:00:00.000Z','2026-12-07T00:00:00.000Z'])
  assert.deepEqual(mapProviderQuotaWindows('nanogpt','fixture',[{...cap,resetAt:'2026-12-03T00:00:00.000Z'}]),[])
  const h=await collectProviderHistory('nanogpt',{apiKey:management},day,now,async()=>assert.fail())
  assert.equal(h.observations.length,0)
})
test('NanoGPT keeps personal quota independent from optional list denial, and rejects redirection/incomplete inventories',async()=>{
  for(const answer of [new Response(null,{status:403}),Response.json({data:[limitRow],total:2}),Response.json({data:[limitRow,limitRow]}),
    Response.json({data:[{...limitRow,daily_rpd_limit:'0'}]}),new Response(null,{status:302,headers:{location:'https://elsewhere.test'}})]){
    const p=await collectProviderPage('nanogpt',{apiKey:management},now,undefined,async input=>String(input).endsWith('/api-keys')?answer:Response.json(quota))
    assert.equal(p.sources?.find(s=>s.id==='nanogpt-management-keys')?.status,'unavailable')
    assert.equal(p.observations.find(o=>o.metricId==='nanogpt.daily_input_tokens_used')?.value,'0')
    assert.ok(!p.observations.some(o=>o.resourceId.startsWith('key/')))
  }
})
test('NanoGPT reads exact numbers from public balance OpenAPI and preserves optional cache telemetry coverage',async()=>{
  const cache={cacheReadInputTokens:0,cacheReadReportedRequests:1,cacheCreationInputTokens:null,cacheCreationReportedRequests:0}
  const p=await history({...usage,totals:{...totals,...cache},byDay:[{...usage.byDay[0],...cache}],
    byModel:[{...usage.byModel[0],...cache}],byDayModel:[{...usage.byDayModel[0],...cache}]})
  assert.equal(p.observations.find(o=>o.metricId==='nanogpt.daily_key_cache_read_input_tokens')?.value,'0')
  assert.ok(!p.observations.some(o=>o.metricId==='nanogpt.daily_key_cache_creation_input_tokens'))
  assert.equal(p.observations.find(o=>o.metricId==='nanogpt.daily_model_cache_creation_reported_requests')?.value,'0')
  const balance=await collectProviderPage('nanogpt',{apiKey:key},now,undefined,async input=>String(input).endsWith('/check-balance')?
    new Response('{"usd_balance":0.00000000000000123,"nano_balance":0.0000000001}',{headers:{'content-type':'application/json'}}):new Response(null,{status:403}))
  assert.deepEqual(balance.observations.map(o=>[o.value,o.unit]),[['0.00000000000000123','money'],['0.0000000001','xno']])
})
test('NanoGPT SDK rejects cross-mode selectors, arbitrary paths, cursors, invalid credentials and future days before transport',async()=>{
  const {findProvider}=await import('../src/catalog.ts')
  const {createProviderHttp}=await import('../../plugin-sdk/src/http.ts')
  const m=findProvider('nanogpt')!,stop:typeof fetch=async()=>assert.fail('unexpected network call')
  for(const [token,path] of [[key,'/api/management/v1/api-keys'],[management,'/api/subscription/v1/usage'],[key,'/api/v1/chat/completions'],
    [key,'/api/v1/usage?from=2026-11-30&to=2026-11-30&group_by=day,model&scope=account']]){
    assert.throws(()=>createProviderHttp(m,{path:path!,auth:'bearer'},{apiKey:token!},stop),{code:'invalid_manifest'})
  }
  for(const token of ['browser-session','sk-nano-not-a-uuid','sk-nano-mgmt-'])await assert.rejects(collectProviderPage('nanogpt',{apiKey:token},now,undefined,stop),{code:'invalid_credentials'})
  await assert.rejects(collectProviderHistory('nanogpt',{apiKey:key},'2026-12-02',now,stop),{code:'invalid_timestamp'})
  await assert.rejects(collectProviderPage('nanogpt',{apiKey:key},now,'extra',stop),{code:'unsupported_cursor'})
})
test('NanoGPT retains Retry-After on unavailable aggregates and classifies a management credential with no permitted reads',async()=>{
  await assert.rejects(collectProviderHistory('nanogpt',{apiKey:key},day,now,async()=>new Response(null,{status:503,headers:{'retry-after':'60'}})),
    (e:unknown)=>e instanceof Error&&'code'in e&&e.code==='upstream_error'&&'retryAt'in e&&typeof e.retryAt==='number')
  await assert.rejects(collectProviderPage('nanogpt',{apiKey:management},now,undefined,async()=>new Response(null,{status:403})),{code:'unauthorized'})
})
