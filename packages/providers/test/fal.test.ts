import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage,collectProviderHistory,findProvider} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'
const now='2026-12-01T05:00:00.000Z',start='2026-11-30T00:00:00Z',end='2026-12-01T00:00:00Z'
const headers='BillingAccountId,InvoiceId,BillingCurrency,ChargePeriodStart,ChargePeriodEnd,BilledCost,EffectiveCost,ListCost,ContractedCost,BillingPeriodStart,BillingPeriodEnd,SubAccountId,ServiceName'
const csv=(source:string)=>headers+'\r\n'+[
  ['shared','inv1','CHF',start,end,'8.1234567891','7','10','8','2026-11-01T00:00:00Z',end,'team-A','"A, B"'],
  ['shared','inv1','CHF',start,end,'-1','','','','2026-11-01T00:00:00Z',end,'team-B','credit'],
  ['shared','inv1','CHF',start,end,'0.5','','','','2026-11-01T00:00:00Z',end,'','tax'],
  ['independent',source==='invoice'?'inv2':'','EUR',start,end,'0','0','0','0','2026-11-01T00:00:00Z',end,'','"quoted ""name"""']
].map(r=>r.join(',')).join('\r\n')+'\r\n'
const amount={endpoint_id:'fal-ai/test',unit:'image',quantity:1,unit_price:2,percent_discount:0,cost_subtotal:2,cost_discount:0,cost_total:2,cost:2,currency:'CHF'}
const event={request_id:'req1',endpoint_id:'fal-ai/test',timestamp:start,cost_total:1.000000001,cost_subtotal:1.000000001,cost_discount:0,cost_estimate_nano_usd:1000000001}
type Answer=(u:URL)=>unknown
const ok:Answer=u=>{
  if(u.pathname.endsWith('/focus'))return new Response(csv(u.searchParams.get('source')!),{headers:{'Content-Type':'text/csv'}})
  if(u.pathname.endsWith('/billing'))return {username:'team',credits:{currency:'USD',current_balance:0}}
  const plain={has_more:false,next_cursor:null}
  if(u.pathname.includes('billing-events'))return {...plain,billing_events:[event]}
  if(u.pathname.includes('/models/usage'))return {...plain,summary:[amount]}
  if(u.pathname.includes('/organization/usage'))return {...plain,summary:[{...amount,username:'team',product:'compute'}]}
  if(u.pathname.includes('/serverless/usage'))return {...plain,summary:[{...amount,unit:'second',app:null,environment:null,machine_type:'gpu',is_surge:false}]}
  return {...plain,summary:[{endpoint_id:'owner/m1',request_count:5,success_count:4,user_error_count:0,error_count:1,total_billable_duration:2.5}]}
}
function collect(answer:Answer=ok,scope='account',calls:URL[]=[]) {
  return collectProviderPage('fal',{apiKey:'fixture',falReportScope:scope,falModelEndpoints:'owner/m1',falServerlessEndpoints:'owner/m1'},now,undefined,async(input,init)=>{
    const u=new URL(String(input));calls.push(u)
    assert.equal(u.origin,'https://api.fal.ai');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
    assert.equal(new Headers(init?.headers).get('authorization'),'Key fixture')
    const res=answer(u);return res instanceof Response?res:Response.json(res)
  })
}
test('fal keeps pooled finalized charges, native axes, nullable rows, estimates and model spend distinct',async()=>{
  const calls:URL[]=[]
  const page=await collect(ok,'organization',calls)
  assert.equal(page.error,undefined)
  const get=(id:string)=>page.observations.filter(p=>p.metricId==='fal.'+id)
  assert.equal(get('focus_invoice_billed_cost').length,2)
  const invoice=get('focus_invoice_billed_cost').find(p=>p.currency==='CHF')!
  assert.equal(invoice.value,'7.6234567891')
  assert.equal(invoice.costEvidence?.effectiveCost,undefined)
  assert.equal(invoice.costEvidence?.billingAccountId,'shared')
  assert.equal(invoice.costEvidence?.reportSource,'fal-organization-focus')
  assert.equal(invoice.costEvidence?.focusInputVersion,undefined)
  assert.equal(get('focus_estimated_cost')[0]?.quality,'estimated')
  assert.equal(get('focus_invoice_billed_cost').find(p=>p.currency==='EUR')?.value,'0')
  assert.equal(get('daily_billed_usage_cost')[0]?.value,'1.000000001')
  assert.ok(get('serverless_machine_seconds').every(p=>p.unit==='seconds'))
  assert.equal(get('organization_estimated_cost')[0]?.currency,'CHF')
  assert.equal(calls.filter(u=>u.pathname.endsWith('/focus')).length,2)
  assert.ok(calls.find(u=>u.pathname==='/v1/organization/focus'&&u.searchParams.get('charge_month')==='2026-11'))
  assert.ok(!calls.some(u=>u.pathname==='/v1/account/focus'))
})
test('fal rejects partial CSV, repeating cursors, wrong invoice charge month and duplicate event ids independently',async()=>{
  for(const mode of ['206','bad-date','duplicate','paging']) {
    const result=await collect(u=>{
      if(u.searchParams.get('source')==='invoice') {
        const body=mode==='bad-date'?csv('invoice').replace(start+','+end,'2026-10-01T00:00:00Z,2026-11-01T00:00:00Z'):csv('invoice')
        return new Response(body,{status:mode==='206'?206:200,headers:{'Content-Type':'text/csv'}})
      }
      if(u.pathname.endsWith('billing-events'))return {billing_events:mode==='duplicate'?[event,event]:[event],has_more:mode==='paging',next_cursor:mode==='paging'?'next':null}
      return ok(u)
    })
    const source=(id:string)=>result.sources?.find(s=>s.id===id)
    if(mode==='206'||mode==='bad-date') assert.equal(source('fal-focus-invoice')?.error,'invalid_response')
    else assert.equal(source('fal-model-events')?.error,'invalid_response')
    assert.ok(result.observations.some(p=>p.metricId==='fal.available_credits'))
  }
})
test('fal retains a complete invoice-less or month-crossing FOCUS partition only as raw evidence',async()=>{
  for (const raw of [csv('invoice').replace('shared,inv1,CHF','shared,,CHF'),csv('invoice').replace(start,'2026-10-28T00:00:00Z')]) {
    const page=await collect(u=>u.searchParams.get('source')==='invoice'?new Response(raw,{headers:{'Content-Type':'text/csv'}}):ok(u))
    const billed=page.observations.filter(p=>p.metricId==='fal.focus_invoice_billed_cost')
    assert.equal(billed.length,1)
    assert.equal(billed[0]?.currency,'EUR')
    const orphan=page.observations.filter(p=>p.metricId==='fal.focus_invoice_unidentified_cost')
    assert.ok(orphan.length)
    assert.ok(orphan.every(p=>!p.costEvidence?.billedCost && p.reportedDate==='2026-11-30'))
  }
})
test('fal retains explicitly zero charges and independently records empty exports, denied invoices and decimal nano-USD',async()=>{
  const calls:URL[]=[]
  const result=await collect(u=>{
    if(u.searchParams.get('source')==='invoice') return new Response(null,{status:403})
    if(u.searchParams.get('source')==='estimate' && u.pathname.endsWith('/focus')) return new Response(headers+'\n',{headers:{'Content-Type':'text/csv'}})
    if(u.pathname.endsWith('/billing-events')) return new Response('{"has_more":false,"next_cursor":null,"billing_events":[{"request_id":"a","endpoint_id":"m","timestamp":"2026-11-30T00:00:00Z","cost_total":90071992547409.94,"cost_estimate_nano_usd":90071992547409931234567,"cost_subtotal":90071992547409.94,"cost_discount":0}]}',{headers:{'Content-Type':'application/json'}})
    return ok(u)
  },'account',calls)
  assert.equal(result.sources?.find(s=>s.id==='fal-focus-invoice')?.status,'unavailable')
  assert.equal(result.sources?.find(s=>s.id==='fal-focus-estimate')?.status,'no_data')
  assert.equal(result.observations.find(s=>s.metricId==='fal.daily_billed_usage_cost')?.value,'90071992547409.931234567')
  assert.ok(calls.every(u=>!u.pathname.includes('/organization/')))
  const zero=await collect(u=>u.pathname.endsWith('/billing-events')?{has_more:false,next_cursor:null,billing_events:[]}:ok(u))
  assert.equal(zero.observations.find(p=>p.metricId==='fal.daily_billing_events')?.value,'0')
  assert.ok(!zero.observations.some(p=>p.metricId==='fal.daily_billed_usage_cost'))
})
test('fal pages only the requested UTC day, retains a month-end invoice in historical reads and rejects unexpected endpoint selections',async()=>{
  const calls:URL[]=[]
  const page=await collectProviderHistory('fal',{apiKey:'fixture'},'2026-11-30',now,async(input)=>{
    const u=new URL(String(input));calls.push(u)
    const r=u.pathname.endsWith('/billing-events')?{billing_events:[{...event,request_id:u.searchParams.get('cursor')?'req2':'req1'}],
      has_more:!u.searchParams.has('cursor'),next_cursor:u.searchParams.has('cursor')?null:'eyJwIjoyfQ=='}:ok(u)
    return r instanceof Response?r:Response.json(r)
  })
  assert.equal(page.error,undefined)
  assert.ok(page.observations.some(p=>p.metricId==='fal.focus_invoice_billed_cost'))
  assert.equal(page.observations.find(p=>p.metricId==='fal.daily_billing_events')?.value,'2')
  assert.ok(calls.filter(u=>u.pathname.endsWith('billing-events')).every(u=>u.searchParams.get('start')==='2026-11-30T00:00:00.000Z'))
  assert.ok(!calls.some(u=>u.pathname.endsWith('/analytics')))
  const invalid=await collect(u=>u.pathname.endsWith('/models/analytics')?{has_more:false,next_cursor:null,summary:[{endpoint_id:'unexpected/model',request_count:1}]}:ok(u))
  assert.equal(invalid.sources?.find(s=>s.id==='fal-model-analytics')?.error,'invalid_response')
})
test('fal only authenticates fixed reads and bounds cursor syntax and page budget',async()=>{
  const manifest=findProvider('fal')!,key={apiKey:'fixture'}
  const send=async()=>Response.json({})
  for(const path of ['/v1/models/usage?source=tagged-estimate','/v1/keys','https://api.fal.ai/v1/account/billing']) {
    assert.throws(()=>createProviderHttp(manifest,{path,auth:'key'},key,send,undefined,now))
  }
  const http=createProviderHttp(manifest,{path:'/v1/models/billing-events',auth:'key',pageParameter:'cursor'},key,send,undefined,now)
  await assert.rejects(http.get('https://other.example/'),/unsupported_cursor/)
  await http.get();await http.get('page2');await http.get('page3')
  await assert.rejects(http.get('page4'),/upstream_error/)
})
test('fal withholds a repeated native CSV line from invoices for the same account and currency',async()=>{
  const raw=csv('invoice'),same=raw.split('\r\n')[1]!
  const page=await collect(u=>u.searchParams.get('source')==='invoice'?new Response(raw+same+'\r\n',{headers:{'Content-Type':'text/csv'}}):ok(u))
  const billed=page.observations.filter(p=>p.metricId==='fal.focus_invoice_billed_cost')
  assert.deepEqual(billed.map(p=>p.currency),['EUR'])
  const held=page.observations.filter(p=>p.metricId==='fal.focus_invoice_unidentified_cost')
  assert.ok(held.length>0)
  assert.ok(held.every(p=>p.currency==='CHF' && p.costEvidence?.billingAccountId==='shared' &&
    p.costEvidence.reportSource==='fal-account-focus' && p.costEvidence?.billedCost===undefined))
})
test('fal limits mixed invoice currencies, contradictory billing periods and blank IDs to unresolved partitions',async()=>{
  const raw=csv('invoice')
  const cases=[
    raw.replace('shared,inv1,CHF','shared,   ,CHF'),
    raw.replace('shared,inv1,CHF','   ,inv1,CHF'),
    raw.replace('shared,inv1,CHF','shared,inv1,USD'),
    raw.replace('2026-11-01T00:00:00Z','2026-10-01T00:00:00Z')
  ]
  for(const body of cases) {
    const page=await collect(u=>u.searchParams.get('source')==='invoice'?new Response(body,{headers:{'Content-Type':'text/csv'}}):ok(u))
    assert.equal(page.sources?.find(s=>s.id==='fal-focus-invoice')?.status,'available')
    const billed=page.observations.filter(p=>p.metricId==='fal.focus_invoice_billed_cost')
    assert.deepEqual(billed.map(p=>p.currency),['EUR'])
    assert.ok(page.observations.some(p=>p.metricId==='fal.focus_invoice_unidentified_cost'))
    assert.ok(!page.observations.some(p=>p.costEvidence?.billingAccountId==='   '))
  }
})
