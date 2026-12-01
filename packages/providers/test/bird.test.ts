import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {collectProviderPage} from '../src/index.ts'
const m=findProvider('bird')!,at='2026-12-01T10:00:00.000Z',token='bt_eu1_fixture',ws='ws_01krdgeqcxet5s7t44vh8rt9mg',org='org_01krdgeqcxet5s7t44vh8rt9mg'
const wallet={id:'wal_01krdgeqcxet5s7t44vh8rt9mg',balance:'-1.00032',settled_balance:'21.43',currency_code:'GBP',renewal_reserved:'0',renewal_required:'2',collection_status:'none',collection_renewal:'2',collection_required:'4',collection_usage_buffer:'1',collection_deficit:'1',credit_limit:'0'}
test('Bird delegated wallet is regional and lossless; partial, cross-region, duplicate and missing data fail closed',async()=>{
  const {readBirdWallets}=await import('../bird/adapter.ts')
  const out=await readBirdWallets(m,'eu1',token,at,async(input,init)=>{
    assert.equal(String(input),'https://eu1.platform.bird.com/v1/organization/billing/wallets')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+token)
    return Response.json({data:[wallet]})
  })
  assert.deepEqual(out.walletIds,[wallet.id]);assert.equal(out.observations.length,9)
  assert.equal(out.observations.find(p=>p.metricId==='bird.wallet_balance')?.value,'-1.00032')
  assert.ok(out.observations.every(p=>p.currency==='GBP'&&p.resourceId==='wallet/'+wallet.id&&p.kind!=='cost'))
  for(const d of [{data:[wallet,wallet]},{data:[{...wallet,balance:12}]},{data:[wallet],hasMore:true},{data:[{...wallet,currency_code:null}]}])
    await assert.rejects(readBirdWallets(m,'eu1',token,at,async()=>Response.json(d)),{code:'invalid_response'})
  await assert.rejects(readBirdWallets(m,'us1',token,at,async()=>assert.fail()),{code:'invalid_credentials'})
})
test('Bird legacy latest day isolates eight aggregate families and preserves postpaid absence',async()=>{
 const seen:string[]=[]
 const result=await collectProviderPage('bird',{apiKey:'legacy-fixture'},at,undefined,async(input,init)=>{
   const u=new URL(String(input));assert.equal(u.origin,'https://rest.messagebird.com');assert.equal(new Headers(init?.headers).get('authorization'),'AccessKey legacy-fixture');seen.push(u.pathname)
   if(u.pathname==='/balance')return Response.json({payment:'postpaid',type:'euros',amount:0})
   assert.equal(u.searchParams.get('periodGroup'),'day');assert.equal(u.searchParams.get('groupBy'),null)
   if(u.pathname.endsWith('/sms'))return Response.json({items:[{timestamp:'2026-11-30T00:00:00Z',message:{},submittedCount:5,deliveredCount:0,processingCount:3,failedCount:0,deliveryImpossibleCount:2}],totalCount:1})
   if(u.pathname.endsWith('/call'))return Response.json({items:[],totalCount:1})
   return Response.json({items:[],[u.pathname.endsWith('/message')?'total_count':'totalCount']:0})
 })
 assert.equal(seen.length,9);assert.equal(result.observations.length,5)
 assert.ok(result.observations.every(p=>p.reportedDate==='2026-11-30'&&p.quality==='actual'))
 assert.equal(result.sources?.find(s=>s.id==='bird-legacy-call')?.status,'unavailable')
})
test('Bird workspace identity gates usage, preserves org/workspace ceilings and exact 64-bit sentinel',async()=>{
 const {collectBirdPage}=await import('../bird/adapter.ts')
 const calls:string[]=[];const fetcher:typeof fetch=async(input,init)=>{
   const u=new URL(String(input));calls.push(u.pathname);assert.equal(u.origin,'https://us1.platform.bird.com')
   assert.equal(new Headers(init?.headers).get('authorization'),'Bearer bk_us1_fixture')
   if(u.pathname==='/v1/workspace')return Response.json({id:ws,organization_id:org,name:'private.name@example.test'})
   if(u.pathname.endsWith('/quotas'))return new Response(JSON.stringify({configuration:'available',data:[{key:'email_mailboxes_max',type:'integer',unit:'count',kind:'counted',enforcement:'create',limit:20,organization_limit:'__inf__',limit_source:'manual',usage:{status:'available',observed_at:at,organization_used:null,organization_remaining:null,remaining:null,workspace_used:0,workspace_remaining:20}}]}).replace('"__inf__"','9223372036854775807'),{headers:{'content-type':'application/json'}})
   if(u.pathname.endsWith('/rates')||u.pathname.endsWith('/rate-limits'))return new Response(null,{status:403})
   if(u.pathname==='/v1/sms/stats/inbound/daily'){
    assert.equal(u.searchParams.get('from'),'2026-11-30');assert.equal(u.searchParams.get('to'),'2026-11-30')
    return Response.json({period:{from:'2026-11-30',to:'2026-11-30',grain:'day'},data:[{bucket:'2026-11-30',received:0}]})
   }
   return new Response(null,{status:403})
 }
 const page=await collectBirdPage(m,{apiKey:'bk_us1_fixture'},at,fetcher)
 assert.equal(calls.length,11);assert.ok(page.observations.some(p=>p.quotaLimitKind==='unlimited'))
 assert.ok(page.observations.some(p=>p.reportedDate==='2026-11-30'&&p.value==='0'));assert.ok(!JSON.stringify(page).includes('private.name'))
 await assert.rejects(collectBirdPage(m,{apiKey:'bt_eu1_pasted'},at,async()=>assert.fail()),{code:'invalid_credentials'})
})
test('Bird daily history preserves distinct conversation grain and validates the native day and attribution',async()=>{
 const {collectBirdPage}=await import('../bird/adapter.ts')
 const calls:string[]=[]
 const page=await collectBirdPage(m,{apiKey:'bk_us1_fixture'},at,async(input)=>{
   const u=new URL(String(input)),p=u.pathname;calls.push(p)
   if(p==='/v1/workspace')return Response.json({id:ws,organization_id:org})
   const day='2026-11-20',period={from:day,to:day,grain:'day',data_as_of:'2026-11-22T04:00:00Z'}
   assert.equal(u.searchParams.get('from'),day);assert.equal(u.searchParams.get('to'),day)
   if(p==='/v1/amb/stats/conversations/daily')return Response.json({period,attribution:'event_time',data:[{bucket:day,counts:{started:3,reopened:5,closed:1,conversations:4}}]})
   if(p==='/v1/amb/stats/inbound/daily')return Response.json({period,attribution:'accepted_time',data:[{bucket:day,received:0}]})
   return new Response(null,{status:403})
 },undefined,'2026-11-20')
 assert.equal(calls.length,9);assert.equal(page.observations.length,4)
 assert.ok(page.observations.some(p=>p.metricId==='bird.workspace_daily_distinct'&&p.value==='4'))
 assert.ok(page.observations.every(p=>p.completeness==='complete'&&p.reportedDate==='2026-11-20'))
 assert.equal(page.sources?.find(s=>s.id==='bird-workspace-amb-in')?.status,'unavailable')
})
test('Bird read rejects contradictory paging headers, foreign region and duplicate JSON fields',async()=>{
 const {readBirdWallets}=await import('../bird/adapter.ts')
 for(const headers of [{'x-bird-region':'us1'},{'x-has-more':'true'},{'x-total-count':'9'}])
   await assert.rejects(readBirdWallets(m,'eu1',token,at,async()=>Response.json({data:[wallet]},{headers:headers as Record<string,string>})),{code:'invalid_response'})
 await assert.rejects(readBirdWallets(m,'eu1',token,at,async()=>new Response('{"data":[],"data":[]}',{headers:{'content-type':'application/json'}})),{code:'invalid_response'})
})
test('Bird refuses unpaged wallet totals that conflict with the documented complete envelope',async()=>{
 const {readBirdWallets}=await import('../bird/adapter.ts')
 await assert.rejects(readBirdWallets(m,'eu1',token,at,async()=>Response.json({data:[],total:4})),{code:'invalid_response'})
})
test('Bird separates shared and workspace rolling rate limits and honors native remaining and reset',async()=>{
 const {collectBirdPage}=await import('../bird/adapter.ts')
 const page=await collectBirdPage(m,{apiKey:'bk_us1_fixture'},at,async(input)=>{
   const path=new URL(String(input)).pathname
   if(path==='/v1/workspace')return Response.json({id:ws,organization_id:org})
   if(path==='/v1/workspace/rate-limits')return Response.json({data:[{key:'api_list',unit:'request',window_seconds:60,organization_limit:300,limit:25,
    attribution:{status:'ready'},usage:{status:'available',observed_at:at,organization_limit:300,organization_remaining:265,workspace_limit:25,workspace_remaining:0,resets_in_seconds:40}}]})
   return new Response(null,{status:403})
 })
 const remaining=page.observations.filter(p=>p.metricId==='bird.rate_remaining')
 assert.deepEqual(remaining.map(p=>[p.resourceId,p.value]),[['organization/'+org+'/rate/api_list/request/60s','265'],['workspace/'+ws+'/rate/api_list/request/60s','0']])
 assert.ok(remaining.every(p=>p.resetAt==='2026-12-01T10:00:40.000Z'&&p.periodStart===undefined))
})
