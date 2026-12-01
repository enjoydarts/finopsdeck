import test from 'node:test'
import assert from 'node:assert/strict'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {account,credits,invoices,pricing,templates,logDay} from '../pdfshift/data.ts'

const wire=(v:unknown)=>parseLosslessJson(JSON.stringify(v)),day='2026-11-18',at='2026-11-19T10:00:00Z',now=Date.parse(at)
const envelope=(name:string,data:unknown)=>wire({success:true,[name]:data})
const list=(data:unknown[],total=data.length,limit=100)=>({has_more:total>data.length,data,total,limit,page:0})
test('PDFShift credit, plan and catalog keep real zero, cadence and original USD units separate',async()=>{
 assert.deepEqual(credits(envelope('credits',{used:15,base:10,total:20,remaining:5})).map(p=>p[1]),['15','10','20','5'])
 assert.deepEqual(credits(envelope('credits',{used:0})).map(p=>p[1]),['0'])
 assert.throws(()=>credits(wire({success:true,error:'private',credits:{used:0}})))
 assert.throws(()=>credits(envelope('credits',{used:'0'})))
 const plan=account(envelope('account',{plan:{name:'sensitive-project',yearly:true,credits:500,price:9,overage:40},hard_limit:0,renew_date:now+10000,email:'private@example.test'}))
 assert.equal(plan.find(p=>p[0]==='plan_credits')?.[1],'500');assert.ok(plan.every(p=>p[2]?.resetAt===undefined))
 assert.doesNotMatch(JSON.stringify(plan),/sensitive|private|USD/)
 const tariff=await pricing(envelope('prices',[{display:'Private customer',name:'shift05',price:9,yearly:false,credits:500,overage:40}]))
 assert.equal(tariff.find(p=>p[0]==='catalog_period_price')?.[2]?.currency,'USD')
 assert.ok(tariff.every(p=>p[0]!=='catalog_overage_rate'));assert.doesNotMatch(JSON.stringify(tariff),/Private customer/)
})
test('PDFShift document inventory reads native count, protects URLs, and keeps a truncated first page separate',async()=>{
 const r=await invoices(envelope('invoices',list([{amount:99,reference:'PS202511-00109',created:now-10000,download_url:'https://private.invalid/?token=secret'}],28,1)),at)
 assert.equal(r.find(p=>p[0]==='invoice_count')?.[1],'28');assert.equal(r.find(p=>p[0]==='invoice_document')?.[2]?.reportedDate,'2026-11-19')
 assert.ok(r.every(p=>!p[2]?.currency));assert.doesNotMatch(JSON.stringify(r),/token|secret|private/)
 assert.throws(()=>templates(envelope('templates',{data:[],page:0,limit:10,total:3,has_more:false})))
 assert.equal(templates(envelope('templates',list([])))[0]?.[1],'0')
})
const baseline={id:13,executed:Date.parse(day+'T18:01:00Z'),sandbox:false,credits:1,error:null,code:200,query:'sensitive',request_id:'private'}
test('PDFShift reports a closed UTC log day once across keys, bounds cursors, strips content and skips unknown empty retention',async()=>{
 const log=(data:unknown[],total=data.length,limit=100)=>envelope('logs',list(data,total,limit))
 const a=await logDay(day,async()=>log([baseline,{...baseline,id:14,request_id:'private2',executed:baseline.executed-1,sandbox:true,error:'private error',credits:5}]))
 assert.equal(a.find(p=>p[0]==='daily_logged_requests')?.[1],'2')
 assert.equal(a.find(p=>p[0]==='daily_production_log_credits')?.[1],'1')
 assert.equal(a.find(p=>p[0]==='daily_logged_errors')?.[1],'1');assert.doesNotMatch(JSON.stringify(a),/sensitive|private/)
 assert.deepEqual(await logDay(day,async()=>log([])),[])
 await assert.rejects(logDay(day,async()=>log([baseline,baseline])))
 await assert.rejects(logDay(day,async()=>log([{...baseline,executed:now}])))
 await assert.rejects(logDay(day,async()=>wire({success:true,logs:{...list([baseline]),partial:true}})))
})

test('PDFShift accepts a dated prefix only with stable before-filter totals or terminal evidence',async()=>{
 const older={...baseline,id:3,executed:Date.parse(day+'T00:00:00Z')-1,request_id:'older'}
 const log=(data:unknown[],total=data.length,more=total>data.length)=>envelope('logs',{...list(data,total),has_more:more})
 const dates:string[]=[]
 const result=await logDay(day,async d=>{
  dates.push(d);return d===day?log([baseline,older],8):log([older],7)
 })
 assert.deepEqual(dates,[day,'2026-11-17']);assert.equal(result[0]?.[1],'1')
 await assert.rejects(logDay(day,async d=>d===day?log([baseline,older],8):log([older],6)))
 await assert.rejects(logDay(day,async()=>log([baseline,{...baseline,id:14}])))
 const empty=await logDay(day,async()=>log([older]));assert.deepEqual(empty,[])
 const paged:number[]=[]
 const two=await logDay(day,async(d,cursor)=>{
  assert.equal(d,day);paged.push(Number(cursor??0));return !cursor?log([baseline],2):log([{...baseline,id:14,request_id:'another'}],2,false)
 })
 assert.deepEqual(paged,[0,13]);assert.equal(two[0]?.[1],'2')
 let attempts=0
 await assert.rejects(logDay(day,async()=>log([{...baseline,id:++attempts,request_id:'row-'+attempts}],7)),{code:'response_too_large'})
 assert.equal(attempts,5)
})

import {collectProviderPage,collectProviderHistory} from '../src/index.ts'
const key={apiKey:'sk_local_fixture'},dailyData={success:true,logs:list([baseline])}
const sources:Record<string,unknown>={
 '/v3/credits/usage':{success:true,credits:{used:3,base:50,total:100,remaining:97}},
 '/v3/account':{success:true,account:{plan:null,renew_date:now+1000,subscription_ends_at:null,hard_limit:null,email:'private@example.invalid'}},
 '/v3/credits/pricing':{success:true,prices:[{name:'shift05',price:9,yearly:false,credits:500,overage:40,display:'do not store'}]},
 '/v3/invoices':{success:true,invoices:list([{reference:'PS202611-00123',created:now-30000,amount:9,download_url:'https://example.invalid/?token=hidden'}],20,1)},
 '/v3/templates':{success:true,templates:list([{slug:'private-slug',name:'private-template',created:now-10000}])},
 '/v3/logs':dailyData
}
function fetcher(calls:string[],overrides:(u:URL)=>Response|undefined=()=>undefined):typeof fetch{
 return async (input,init)=>{
  const u=new URL(String(input));calls.push(u.pathname)
  assert.equal(u.origin,'https://api.pdfshift.io');assert.equal(init?.method,'GET');assert.equal(init.redirect,'manual')
  assert.equal(new Headers(init.headers).get('x-api-key'),key.apiKey);assert.equal(new Headers(init.headers).get('authorization'),null)
  if(u.pathname==='/v3/logs')assert.deepEqual(Object.fromEntries(u.searchParams),{before:'2026-11-19T00:00:00.000Z',limit:'100'})
  else assert.equal(u.search,'')
  const result=overrides(u);if(result)return result
  assert.ok(Object.hasOwn(sources,u.pathname));return Response.json(sources[u.pathname])
 }
}
test('PDFShift public collection isolates account sources, UTC archives, catalog from spend, and private data',async()=>{
 const calls:string[]=[],receipt='2026-11-19T10:04:33Z'
 const page=await collectProviderPage('pdfshift',key,at,undefined,fetcher(calls),()=>receipt)
 assert.equal(page.error,undefined);assert.equal(calls.length,6)
 assert.equal(page.sources?.filter(s=>s.status==='available').length,5);assert.equal(page.sources?.find(s=>s.id==='pdfshift-account')?.status,'no_data')
 assert.deepEqual(page.refreshMetricIds,[])
 assert.ok(page.refreshResourceMetrics?.some(s=>s.resourceId==='account'&&s.metricIds.includes('pdfshift.hard_credit_limit')))
 assert.ok(page.refreshResourceMetrics?.every(s=>s.resourceId!=='invoice'))
 assert.doesNotMatch(JSON.stringify(page),/private@|hidden|sensitive|private-slug|do not store|sk_local/)
 assert.ok(page.observations.every(p=>p.kind!=='cost'&&p.observedAt==='2026-11-19T10:04:33.000Z'))
 const price=page.observations.find(p=>p.metricId==='pdfshift.catalog_period_price')!
 assert.deepEqual([price.value,price.currency,price.resourceId],['9','USD','plan/monthly/shift05'])
 const hCalls:string[]=[],h=await collectProviderHistory('pdfshift',key,day,at,fetcher(hCalls))
 assert.deepEqual(hCalls,['/v3/logs']);assert.equal(h.refreshMetricIds,undefined)
 assert.ok(h.observations.length&&h.observations.every(p=>p.reportedDate===day&&p.periodStart===day+'T00:00:00.000Z'))
 await assert.rejects(collectProviderHistory('pdfshift',key,'2026-11-19',at,fetcher(hCalls)),{code:'invalid_timestamp'})
})
test('PDFShift public pricing alone cannot authenticate a connection and log failures retain independent account credits',async()=>{
 const allProtectedDenied=(u:URL)=>u.pathname==='/v3/credits/pricing'?undefined:new Response(null,{status:401})
 await assert.rejects(collectProviderPage('pdfshift',key,at,undefined,fetcher([],allProtectedDenied)),{code:'unauthorized'})
 const page=await collectProviderPage('pdfshift',key,at,undefined,fetcher([],u=>u.pathname==='/v3/logs'?Response.json({...dailyData,error:'partial'}):undefined))
 assert.equal(page.sources?.find(s=>s.id==='pdfshift-logs')?.status,'unavailable')
 assert.ok(page.observations.some(p=>p.metricId==='pdfshift.used_credits'))
 assert.ok(page.observations.every(p=>!p.metricId.startsWith('pdfshift.daily_')))
})

test('PDFShift sums measured output and duration for successful production and sandbox rows, preserving zero and missing fields',async()=>{
 const entry=(id:number,sandbox:boolean,code:number,duration:number|null,filesize:number|null)=>({...baseline,id,request_id:'request-'+id,sandbox,code,duration,filesize})
 const rows=[entry(1,false,200,1234,25000),entry(2,true,200,0,0),entry(3,false,201,6,123),entry(4,false,422,999,999)]
 const daily=(data:unknown[])=>logDay(day,async()=>envelope('logs',list(data)))
 const points=await daily(rows)
 for(const [key,v] of [['daily_production_duration_ms','1240'],['daily_production_output_bytes','25123'],['daily_sandbox_duration_ms','0'],['daily_sandbox_output_bytes','0']])
  assert.equal(points.find(p=>p[0]===key)?.[1],v)
 const incomplete=await daily([...rows,entry(5,false,200,null,3)])
 assert.equal(incomplete.find(p=>p[0]==='daily_production_duration_ms'),undefined)
 assert.equal(incomplete.find(p=>p[0]==='daily_production_output_bytes')?.[1],'25126')
 assert.ok((await daily([rows[1]])).every(p=>!p[0].startsWith('daily_production_duration_')&&!p[0].startsWith('daily_production_output_')))
})
