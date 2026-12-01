import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
import {collectHanzoPage} from '../hanzo/adapter.ts'
import {findPlugin} from '../src/index.ts'
const now='2026-11-14T12:00:00.000Z', start='2026-11-13T00:00:00Z',end='2026-11-14T00:00:00Z'
const manifest=()=>findPlugin('hanzo')!.manifest,creds={apiKey:'fixture'}
const txn=(id:string,date:string,amount='0.000000000000000009')=>({transactionId:id,createdAt:date,amount:0,decimal:amount,metadata:{model:'private'}})
const ledger=(rows:unknown[])=>({user:'acme',count:rows.length,usage:rows})
const request= (changes:Record<string,unknown>={}):typeof fetch=>async(input,init)=>{
 const url=new URL(String(input))
 assert.equal(url.origin,'https://api.hanzo.ai')
 assert.equal(init?.method,'GET')
 assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
 if(url.pathname==='/v1/usage/summary'){
  assert.equal(url.searchParams.get('range'),'custom')
  assert.equal(Date.parse(url.searchParams.get('start')!),Date.parse(start))
  assert.equal(Date.parse(url.searchParams.get('end')!),Date.parse(end))
 }else if(url.pathname!=='/v1/billing/invoices')assert.equal(url.search,'')
 const bodies:Record<string,unknown>={
  '/v1/billing/balance':{account:'private',available:0,cash:0,line:0,holds:0,credit:0,prepaid:0,creditLimit:100,due:0,balance:0},
  '/v1/billing/usage':ledger([txn('new',end,'400'),txn('inside',start),txn('older','2026-11-12T00:00:00Z')]),
  '/v1/usage/summary':{range:'custom',start,end,scope:{org:'acme',user:'private'},sources:{commerce:true,warehouse:true},
    spend:{available:true,totalCents:99999},llm:{available:true,source:'hanzo.cloud_usage',requests:1,tokens:9,promptTokens:2,completionTokens:7,models:1,cacheReadTokens:0,cacheWriteTokens:0,costCents:0,cacheSavedCents:1}},
  '/v1/billing/credit-balance':{userId:'private',balances:[{currency:'jpy',available:19}]},
  '/v1/billing/credits':{grants:[],count:0},'/v1/billing/alerts':[],'/v1/billing/subscriptions':{count:0,subscriptions:[]},
  '/v1/billing/usage/accounts':{scope:'user',source:'routed',accounts:[],total:{accounts:0,requests:0,promptTokens:0,completionTokens:0,totalTokens:0,costCents:0}},
  '/v1/billing/invoices':{count:1,invoices:[{id:'i1',userId:'private',currency:'kwd',status:'paid',subtotal:123,tax:0,discount:0,creditApplied:0,amountDue:123,amountPaid:123,
    createdAt:start,updatedAt:end,periodStart:'2026-10-01T00:00:00Z',periodEnd:'2026-11-01T00:00:00Z',customerEmail:'private'}]}
 }
 const body=changes[url.pathname]??bodies[url.pathname]
 assert.ok(body)
 return body instanceof Response?body:Response.json(body)
}
test('Hanzo preserves exact charged debits, explicit native zero and independent subject/organization documents',async()=>{
 const page=await collectHanzoPage(manifest(),creds,now,request())
 assert.equal(page.error,undefined)
 const get=(id:string)=>page.observations.find(x=>x.metricId==='hanzo.'+id)
 assert.equal(get('daily_reported_spend')?.value,'0.000000000000000009')
 assert.equal(get('daily_reported_spend')?.costEvidence?.billingAccountId,'acme')
 assert.equal(get('daily_llm_tokens')?.value,'9')
 assert.equal(get('spendable_credit_balance')?.value,'19')
 assert.equal(get('invoice_amount_paid')?.value,'0.123')
 assert.equal(get('invoice_amount_paid')?.currency,'KWD')
 assert.equal(get('available_balance')?.value,'0')
 assert.equal(page.observations.filter(x=>x.kind==='cost').length,1)
 assert.ok(!JSON.stringify(page).includes('private'))
})
test('Hanzo isolates unavailable warehouse, truncated reports, duplicate transactions, missing precision and error envelopes',async()=>{
 for(const body of [ledger([txn('dup',start),txn('dup',start)]),ledger([{...txn('x',start),decimal:undefined}]),
  {...ledger([]),next_cursor:'more'},{...ledger([]),is_complete:false},ledger([txn('late',start),txn('new',end)])]){
  const p=await collectHanzoPage(manifest(),creds,now,request({'/v1/billing/usage':body}))
  assert.ok(!p.observations.some(x=>x.kind==='cost'))
  assert.ok(p.observations.some(x=>x.metricId==='hanzo.daily_llm_tokens'))
  assert.ok(!p.refreshMetricIds?.includes('hanzo.daily_reported_spend'))
 }
 const p=await collectHanzoPage(manifest(),creds,now,request({'/v1/billing/usage':ledger([txn('prior','2026-11-12T14:00:00Z')]),'/v1/usage/summary':new Response(null,{status:403})}),'2026-11-13')
 assert.equal(p.observations.find(x=>x.kind==='cost')?.value,'0')
 assert.equal(p.observations.length,1)
})
test('Hanzo limits fixed reads to the reviewed origin, path, and parameters',async()=>{
 for(const path of ['/v1/finance/usage','/v1/billing/usage?user=another','/v1/billing/payment-methods']){
  await assert.rejects(async()=>createProviderHttp(manifest(),{path,auth:'bearer'},creds,()=>{throw Error('unexpected network')}).get(),{code:'invalid_manifest'})
 }
})
test('Hanzo reads explicit current cap and live subscription terms without counting them as charges',async()=>{
 const cap={id:'cap1',userId:'private',threshold:77,currency:'usd',enforce:true,softPct:85,rateLimitRpm:0,period:'2026-11',resetsAt:'2026-12-01T00:00:00Z'}
 const subscription={id:'s1',userId:'private',status:'active',quantity:3,seats:2,cancelAtPeriodEnd:false,
  currentPeriodStart:'2026-11-01T00:00:00Z',currentPeriodEnd:'2026-12-01T00:00:00Z',plan:{price:1000,currency:'usd',interval:'month'},mrrCents:3000}
 const p=await collectHanzoPage(manifest(),creds,now,request({'/v1/billing/alerts':[cap],'/v1/billing/subscriptions':{count:2,subscriptions:[subscription,{...subscription,id:'s2',test:true}]}}))
 assert.equal(p.observations.find(x=>x.metricId==='hanzo.cap_threshold')?.value,'0.77')
 assert.equal(p.observations.find(x=>x.metricId==='hanzo.subscription_quantity')?.value,'3')
 assert.equal(p.observations.filter(x=>x.metricId==='hanzo.subscription_quantity').length,1)
 assert.ok(!p.observations.some(x=>x.metricId==='hanzo.cap_rate_limit'))
 assert.equal(p.observations.filter(x=>x.kind==='cost').length,1)
})
test('Hanzo groups only native product attribution and rejects incompatible rounded and exact amounts',async()=>{
 const row={...txn('one',start,'0.004'),metadata:{product:'inference'}}
 const p=await collectHanzoPage(manifest(),creds,now,request({'/v1/billing/usage':ledger([row])}),'2026-11-13')
 assert.equal(p.observations.find(x=>x.metricId==='hanzo.daily_product_spend')?.value,'0.004')
 assert.equal(p.observations.find(x=>x.metricId==='hanzo.daily_product_debits')?.resourceId,'organization/acme/product/inference')
 const wrong=await collectHanzoPage(manifest(),creds,now,request({'/v1/billing/usage':ledger([{...row,amount:100000}])}),'2026-11-13')
 assert.ok(!wrong.observations.some(x=>x.kind==='cost'))
})
test('Hanzo requires proof that a nonempty book was read, and never interprets a missing exact amount as a free call',async()=>{
 for(const rows of [[],[{transactionId:'might-be-free',createdAt:start,amount:0,metadata:{}}]]){
  const p=await collectHanzoPage(manifest(),creds,now,request({'/v1/billing/usage':ledger(rows)}))
  assert.equal(p.sources?.find(s=>s.id==='hanzo-charged-usage')?.status,'unavailable')
  assert.ok(!p.refreshMetricIds?.includes('hanzo.daily_reported_spend'))
  assert.ok(!p.observations.some(x=>x.kind==='cost'))
 }
})
test('Hanzo reads 2,000 rows through the fixed transport and requires the oldest row strictly before the requested date at the cap',async()=>{
 const rows=Array.from({length:2000},(_,i)=>({...txn('id-'+i,start,'0.001'),metadata:{product:'inference',model:'x'.repeat(55)}}))
 assert.ok(JSON.stringify(rows).length>256*1024)
 for(const covered of [false,true]){
  if(covered)rows.at(-1)!.createdAt='2026-11-12T23:59:59Z'
  const p=await collectHanzoPage(manifest(),creds,now,request({'/v1/billing/usage':ledger(rows)}),'2026-11-13')
  assert.equal(p.observations.find(x=>x.kind==='cost')?.value,covered?'1.999':undefined)
  assert.equal(p.sources?.find(x=>x.id==='hanzo-charged-usage')?.status,covered?'available':'unavailable')
 }
})
test('Hanzo rejects partial HTTP200s, duplicates and stale windows while keeping independently verified wallet funds',async()=>{
 for(const body of [new Response('{"user":"acme","count":0,"count":1,"usage":[]}',{headers:{'content-type':'application/json'}}),
  Response.json(ledger([txn('x',start)]),{headers:{'content-range':'items 0-0/12'}})]){
  const p=await collectHanzoPage(manifest(),creds,now,request({'/v1/billing/usage':body,'/v1/usage/summary':{range:'custom',start,end:'2026-11-14T00:00:00.00001Z',scope:{org:'acme'},sources:{warehouse:true}}}))
  assert.ok(!p.observations.some(x=>x.kind==='cost'||x.metricId==='hanzo.daily_llm_tokens'))
  assert.ok(p.observations.some(x=>x.metricId==='hanzo.available_balance'))
 }
})
