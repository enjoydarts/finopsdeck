import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {convertapiAccount,convertapiActivity,convertapiFormats} from '../convertapi/data.ts'

const day='2026-11-14'
const json=(v:unknown)=>parseLosslessJson(JSON.stringify(v))
const event=(time:string,ok:boolean,from='docx',to='pdf')=>({
 CreatedAt:time,Result:ok,ExecutionTime:5,Converter:'internal',SourceFormat:from,DestinationFormat:to,
 Source:'private document filename.pdf',Ip:'192.0.2.1',Error:ok?'':'private failure explanation'
})
test('ConvertAPI keeps active, included and consumed independently from the service plan and money',()=>{
 const points=convertapiAccount(json({Active:false,ConversionsTotal:0,ConversionsConsumed:5,SecondsLeft:500,FullName:'private',
  Email:'private@example.invalid',Secret:'omitted credential',ApiKey:764392}))
 assert.deepEqual(points,[['used_conversions','5'],['included_conversions','0'],['account_active','0']])
 assert.deepEqual(convertapiAccount(json({Active:false,ConversionsTotal:null,ConversionsConsumed:0})),[['used_conversions','0'],['account_active','0']])
 for(const bad of [{},{Active:'true',ConversionsTotal:10,ConversionsConsumed:2},{Active:true,ConversionsTotal:'0',ConversionsConsumed:0},
  {Active:true,ConversionsTotal:20,ConversionsConsumed:1,Code:500},{Active:true,ConversionsTotal:0,ConversionsConsumed:-1}]){
  assert.throws(()=>convertapiAccount(json(bad)))
 }
})
test('ConvertAPI selects the native wall date, strips metadata, counts failed and successful attempts for every safe format pair',()=>{
 const rows=[event('2026-11-13T23:59:59Z',false),event(day+'T00:00:00Z',false),event(day+'T23:59:59.9999999',true),
  event(day+'T12:01:00+02:00',true,'pdf','jpg'),event('2026-11-15T00:00:00Z',true)]
 const result=convertapiActivity(json(rows),day)
 assert.deepEqual(result.points.map(([k,v])=>[k,v]),[['daily_conversion_attempts','3'],['daily_successful_conversions','2'],['daily_failed_conversions','1']])
 assert.ok(result.points.every(([, ,d])=>d?.reportedDate===day&&!d.periodStart&&!d.periodEnd))
 const formats=convertapiFormats(result)
 assert.deepEqual(formats.map(([k,v,d])=>[k,v,d?.resourceId]),[
  ['daily_format_conversion_attempts','2','format/docx/pdf'],['daily_format_successful_conversions','1','format/docx/pdf'],
  ['daily_format_failed_conversions','1','format/docx/pdf'],['daily_format_conversion_attempts','1','format/pdf/jpg'],
  ['daily_format_successful_conversions','1','format/pdf/jpg'],['daily_format_failed_conversions','0','format/pdf/jpg']])
 assert.doesNotMatch(JSON.stringify([result.points,formats]),/private|192\.0\.2|internal/)
})
test('ConvertAPI empty or expired history stays unknown and ambiguous activity fails closed',()=>{
 assert.deepEqual(convertapiActivity(json([]),day).points,[])
 const row=event(day+'T02:00:00Z',true)
 for(const data of [{data:[]},[row,row],[{...row,CreatedAt:'2026-02-30T05:00:00'}],[{...row,CreatedAt:'2026-11-12T00:00:00Z'}],
  [{...row,CreatedAt:day+'T00:01:00+11:00'}],[{...row,Result:'false'}],[{...row,HasMore:true}]]){
  assert.throws(()=>convertapiActivity(json(data),day))
 }
 const unsafe=convertapiActivity(json([event(day+'T04:00:00',true,'private account name','pdf')]),day)
 assert.equal(unsafe.points[0]?.[1],'1');assert.throws(()=>convertapiFormats(unsafe))
})

import {findProvider} from '../src/catalog.ts'
import {collectProviderHistory,collectProviderPage} from '../src/index.ts'
import {collectConvertapiPage,convertapiHistoryFloor,convertapiReportingDate} from '../convertapi/adapter.ts'
const creds={apiKey:'synthetic-master-token'},now='2026-11-16T00:00:00Z',manifest=findProvider('convertapi')!
function requests(stats:unknown,account:unknown={Active:true,ConversionsTotal:10,ConversionsConsumed:11},calls:string[]=[]):typeof fetch{
 return async(input,init)=>{
  const u=new URL(String(input))
  assert.equal(u.origin,'https://v2.convertapi.com');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  assert.deepEqual([...new Headers(init?.headers)], [['accept','application/json'],['authorization','Bearer '+creds.apiKey]])
  const dated=u.pathname==='/user/statistic';assert.ok(dated||u.pathname==='/user')
  assert.deepEqual(Object.fromEntries(u.searchParams),dated?{startDate:'2026-11-13',endDate:'2026-11-15'}:{})
  calls.push(u.pathname)
  const response=dated?stats:account
  return response instanceof Response?response:Response.json(response)
 }
}
test('ConvertAPI uses one master credential for account and padded history, preserves independent failures',async()=>{
 const at=()=>'2026-11-16T00:01:30Z',log:string[]=[]
 const p=await collectProviderPage('convertapi',creds,now,undefined,requests([event(day+'T03:00:00Z',true)],undefined,log),at)
 assert.equal(p.error,undefined);assert.equal(log.length,2)
 assert.ok(p.observations.every(o=>o.observedAt==='2026-11-16T00:01:30.000Z'&&o.currency===undefined&&!o.periodEnd))
 assert.equal(p.observations.find(o=>o.metricId==='convertapi.used_conversions')?.value,'11')
 assert.equal(p.observations.find(o=>o.metricId==='convertapi.daily_format_failed_conversions')?.value,'0')
 assert.ok(p.sources?.every(s=>s.status==='available'))
 const restricted=await collectConvertapiPage(manifest,creds,now,requests(new Response(null,{status:403})))
 assert.equal(restricted.error,'unauthorized');assert.ok(restricted.refreshMetricIds?.includes('convertapi.used_conversions'))
 assert.ok(!restricted.refreshMetricIds?.includes('convertapi.daily_conversion_attempts'))
 const badFormat=await collectConvertapiPage(manifest,creds,now,requests([event(day+'T03:00:00Z',true,'unknown-private','pdf')]),day)
 assert.equal(badFormat.error,'invalid_response');assert.equal(badFormat.observations.length,3)
 assert.equal(badFormat.sources?.find(s=>s.id==='convertapi-statistics-formats')?.status,'unavailable')
 const deleted=await collectProviderHistory('convertapi',creds,day,now,requests([]))
 assert.deepEqual(deleted.observations,[]);assert.equal(deleted.refreshMetricIds,undefined);assert.ok(deleted.sources?.every(s=>s.status==='no_data'))
 assert.equal(convertapiReportingDate(now),day)
 assert.equal(convertapiHistoryFloor(Date.parse('2024-03-01T13:00:00Z')),'2023-02-28')
 const old=await collectConvertapiPage(manifest,creds,now,requests([]),'2024-11-14');assert.deepEqual(old.observations,[])
 await assert.rejects(collectConvertapiPage(manifest,creds,now,requests([]),'2026-11-15'),{code:'invalid_timestamp'})
 await assert.rejects(collectConvertapiPage(manifest,creds,now,requests(new Response(null,{status:429})),day),{code:'rate_limited'})
})
