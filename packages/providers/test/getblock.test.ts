import test from 'node:test'
import assert from 'node:assert/strict'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {balance,plan,pricingRow,webhookLimits,webhookStats} from '../getblock/data.ts'
const wire=(v:unknown)=>parseLosslessJson(JSON.stringify(v)),at='2026-12-01T12:00:00.000Z'
const val=(rows:ReturnType<typeof balance>,key:string)=>rows.find(([id])=>id===key)?.[1]
test('GetBlock preserves exact cents and independent CU observations, and rejects contradictory totals',()=>{
 const b=balance(parseLosslessJson('{"credits":{"balance_cents":9007199254740993},"cu":{"total_balance":21,"main_balance":20,"extra_balance":1}}'))
 assert.equal(val(b,'prepaid_balance'),'90071992547409.93');assert.equal(val(b,'compute_units_remaining'),'21')
 assert.throws(()=>balance(wire({cu:{total_balance:10,main_balance:9,extra_balance:2}})))
 assert.throws(()=>balance(wire({credits:{balance_cents:1.01}})))
 assert.equal(val(balance(wire({credits:{balance_cents:0}})),'prepaid_balance'),'0')
})
test('GetBlock no-plan and unreported limit zero carry distinct native semantics',()=>{
 assert.equal(val(plan(wire({has_plan:false,plan:null}),at),'has_plan'),'0')
 const b=plan(wire({has_plan:true,plan:{id:'pro',status:'grace_period',type:'trial',period:'1m',limits:{rps:3,max_tokens:0,cu_amount:50,cu_replenishment:'daily'}}}),at)
 assert.equal(val(b,'plan_rps_limit'),'3');assert.equal(val(b,'plan_token_limit'),undefined);assert.equal(val(b,'plan_trial'),'1')
 assert.throws(()=>plan(wire({has_plan:false,plan:{id:'pro'}}),at))
})
test('GetBlock account quotes preserve decimal major currency and full billing period',()=>{
 const rows=pricingRow(wire({id:'pro',currency:'USD',periods:[{period:'12m',base:5988,first_payment:3592.8,renewal:4790}]}))
 assert.equal(val(rows,'plan_first_quote'),'3592.8');assert.equal(rows.find(([k])=>k==='plan_first_quote')?.[2]?.resourceId,'offer/pro/12m')
 assert.throws(()=>pricingRow(wire({id:'pro',currency:'USD',periods:[{period:'12m',base:1.234}]})))
})
test('GetBlock webhook address and event sentinels do not manufacture a zero limit; unavailable rates preserve lifetime totals',()=>{
 const q=webhookLimits(wire({plan_required:false,caps:{addresses_per_account:0,events_per_second:2,events_burst:0,active_webhooks:0},usage:{account_addresses:0}}))
 assert.equal(val(q,'webhook_addresses_unlimited'),'1');assert.equal(val(q,'webhook_addresses_limit'),undefined);assert.equal(val(q,'webhook_burst_limit'),'2')
 const id='wh_4Qk7Xz9pLm2R',p=webhookStats(wire({webhook_id:id,delivered_total:0,failed_total:3,rate_limited_total:0,rates_available:false,rates:null,updated_at:at}),id,at)
 assert.equal(val(p,'webhook_failed_total'),'3');assert.equal(val(p,'webhook_window_failed'),undefined)
 assert.throws(()=>webhookStats(wire({webhook_id:'wh_7hK2mPq9Wx3Z',delivered_total:0}),id,at))
})

import {collectProviderPage} from '../src/index.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
const creds={apiKey:'gb_fixture_only'}
const prefix='/api/v1/',hook=(i:number)=>'wh_'+String.fromCharCode(65+i).repeat(12)
const defaults:Record<string,unknown>={
 balance:{credits:{balance_cents:1234},cu:{main_balance:10,extra_balance:20,total_balance:30}},
 subscription:{has_plan:true,plan:{id:'free',status:'active',type:'regular',limits:{rps:20,max_tokens:2,cu_amount:50000,cu_replenishment:'daily'}}},
 'webhooks/limits':{tier:'free',plan_required:false,caps:{addresses_per_account:0,events_per_second:0,events_burst:0},usage:{account_addresses:4}},
 tokens:[{id:'secret_rpc_fixture_only',name:'privateTokenName',endpoint:'https://private.invalid/secret_rpc_fixture_only',status:'active',mode:'full',region:'eu-central-1',protocol:'eth',network:'mainnet',api:'json-rpc',namespace:'shared'}],
 dedicated:[{id:'N1',name:'privateNodeName',status:'active',apis:['ws','jsonrpc'],addons:[],auto_renews:false}],
 limitless:[{id:'N2',rps_limit:50,status:'pending',apis:['ws']}],subscriptions:[{id:'s-plan',product_type:'plan',status:'grace_period'}],
 pricing:[{id:'pro',currency:'USD',periods:[{period:'12m',base:5988,first_payment:3592.8,renewal:4790}]}],
 webhooks:{items:Array.from({length:8},(_,i)=>({id:hook(i),status:'active',target_url:'https://private.invalid',filters:{addresses:['privateAddress']}}))},
 'address-lists':{items:[{id:'al_AAAAAAAAAAAA',name:'privateAddressList',entry_count:52}]}
}
function fixture(extra:Record<string,unknown>={},calls:string[]=[]):typeof fetch{return async(input,init)=>{
 const u=new URL(String(input)),path=u.pathname.slice(prefix.length)
 assert.equal(u.origin,'https://public-api.getblock.io');assert.equal(init?.method,'GET');assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+creds.apiKey)
 assert.equal(init?.redirect,'manual');assert.equal(init?.body,undefined);assert.ok(u.pathname.startsWith(prefix))
 calls.push(path+u.search)
 const detailed=extra[path+u.search]
 if(detailed!==undefined)return detailed instanceof Response?detailed:Response.json(detailed)
 if(extra[path] instanceof Response)return extra[path] as Response
 if(path.endsWith('/stats'))return Response.json({webhook_id:path.split('/')[1],delivered_total:5,failed_total:1,rate_limited_total:0,rates_available:true,rates:{window_60s:{delivered:1,failed:0},window_300s:{delivered:2,failed:1},window_3600s:{delivered:5,failed:1}}})
 const v=extra[path]??defaults[path]
 if(v instanceof Response)return v
 if(Array.isArray(v)){
  const off=Number(u.searchParams.get('offset')),key=path==='pricing'?'plans':path==='dedicated'||path==='limitless'?'nodes':path
  assert.deepEqual([...u.searchParams.keys()],['limit','offset']);assert.equal(u.searchParams.get('limit'),'100')
  return Response.json({total:v.length,limit:100,offset:off,[key]:v.slice(off,off+100)})
 }
 if(path==='webhooks'||path==='address-lists')assert.equal(u.searchParams.get('limit'),'200')
 else assert.equal(u.search,'')
 assert.ok(v,path);return Response.json(v)
}}
const collect=(extra:Record<string,unknown>={},cursor?:string,calls?:string[])=>collectProviderPage('getblock',creds,at,cursor,fixture(extra,calls))
test('GetBlock account sources, consent scope, terminal rosters, stats and quotes remain distinct through all phases',async()=>{
 const root=await collect(),first=await collect({},root.nextCursor),last=await collect({},first.nextCursor),all=[...root.observations,...first.observations,...last.observations]
 assert.equal(root.nextCursor,'gb1:webhooks');assert.match(first.nextCursor!,/^gb1:[0-9a-f]{64}:7$/);assert.equal(last.nextCursor,undefined)
 assert.equal(root.observations.find(o=>o.metricId==='getblock.webhook_addresses_used')?.quotaLimitKind,'unlimited')
 assert.equal(all.find(o=>o.metricId==='getblock.prepaid_balance')?.value,'12.34')
 assert.equal(all.filter(o=>o.metricId==='getblock.webhook_delivered_total').length,8)
 assert.equal(all.find(o=>o.metricId==='getblock.plan_first_quote')?.currency,'USD')
 assert.equal(all.find(o=>o.metricId==='getblock.node_rps_limit')?.resourceId,'limitless/N2')
 assert.ok(!/secret_rpc_fixture|private|gb_fixture/.test(JSON.stringify([root,first,last])))
 assert.deepEqual(await mapCostRecords('getblock','fixture',all),[])
})
test('GetBlock refuses partial inventory, duplicate and oversized scans, and never clears unrelated populations',async()=>{
 const tokens=Array.from({length:101},(_,i)=>({id:'id'+i,status:'active'})),same={...tokens[99]}
 const p=await collect({tokens,'tokens?limit=100&offset=100':{total:101,limit:100,offset:100,tokens:[same]},dedicated:new Response(null,{status:403})})
 assert.equal(p.error,'invalid_response');assert.ok(!p.observations.some(o=>o.metricId==='getblock.endpoint_tokens'))
 assert.ok(!p.completedResourcePrefixes?.includes('dedicated/'));assert.ok(p.completedResourcePrefixes?.includes('limitless/'))
 const truncated=await collect({'tokens?limit=100&offset=0':{total:0,offset:0,limit:100,tokens:[],has_more:true}})
 assert.equal(truncated.error,'invalid_response')
 const huge=await collect({tokens:Array.from({length:301},(_,i)=>({id:'id'+i}))});assert.equal(huge.error,'response_too_large')
 const ok=await collect({tokens});assert.equal(ok.observations.find(o=>o.metricId==='getblock.endpoint_tokens')?.value,'101')
})
test('GetBlock retries transient failures on the same phase and refuses to advance a changed native roster',async()=>{
 const first=await collect({},'gb1:webhooks')
 await assert.rejects(collect({webhooks:{items:[{id:hook(0)}]}},first.nextCursor),{code:'unsupported_cursor'})
 await assert.rejects(collect({['webhooks/'+hook(7)+'/stats']:new Response(null,{status:429,headers:{'retry-after':'37'}})},first.nextCursor),{code:'rate_limited'})
 await assert.rejects(collect({balance:new Response(null,{status:503})}),{code:'upstream_error'})
 const denied=await collect({balance:new Response(null,{status:403})});assert.equal(denied.error,undefined);assert.ok(denied.observations.some(o=>o.metricId==='getblock.has_plan'))
 const changed=await collect({'webhooks?limit=200':{items:[{id:hook(0)}],next_cursor:'pageA'},'webhooks?limit=200&cursor=pageA':{items:[{id:hook(0)}]}},'gb1:webhooks')
 assert.equal(changed.error,'invalid_response');assert.ok(!changed.completedResourcePrefixes?.includes('webhook/'))
})
test('GetBlock keeps documented unfiltered account totals when details exceed the row bound',async()=>{
 const rows=Array.from({length:301},(_,i)=>({id:'id'+i}))
 const calls:string[]=[]
 const result=await collect({tokens:rows,dedicated:rows,subscriptions:rows,limitless:rows},undefined,calls)
 assert.equal(result.error,'response_too_large')
 for(const [family,metric] of [['tokens','endpoint_tokens'],['dedicated','dedicated_nodes'],['subscriptions','subscriptions']]){
  const point=result.observations.find(o=>o.metricId==='getblock.'+metric)
  assert.equal(point?.value,'301')
  assert.equal(point?.resourceId,'account')
  assert.equal(result.sources?.find(s=>s.id==='getblock-'+family)?.status,'unavailable')
  assert.equal(result.sources?.find(s=>s.id==='getblock-'+family+'-total')?.status,'available')
 }
 assert.ok(!result.observations.some(o=>['getblock.endpoint_tokens_by_dimension','getblock.node_state','getblock.subscription_state','getblock.limitless_nodes'].includes(o.metricId)))
 assert.deepEqual(result.completedResourcePrefixes,[])
 assert.deepEqual(result.resources,[])
 assert.ok(!result.refreshResourceMetrics?.some(r=>['tokens','dedicated','limitless','subscription'].includes(r.resourceId)))
 assert.ok(!calls.some(p=>p.includes('offset=100')))
 const badPage={total:301,limit:100,offset:0,tokens:Array(100).fill({id:'duplicate'})}
 const invalid=await collect({'tokens?limit=100&offset=0':badPage})
 assert.equal(invalid.error,'invalid_response')
 assert.ok(!invalid.observations.some(o=>o.metricId==='getblock.endpoint_tokens'))
})
