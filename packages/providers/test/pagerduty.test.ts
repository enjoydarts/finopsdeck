import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {pagerdutyLicenses,pagerdutyAdvance,pagerdutyIncidents} from '../pagerduty/data.ts'

const d='2026-11-29',start=d+'T00:00:00Z',end='2026-11-30T00:00:00Z'
const body=(value:unknown)=>parseLosslessJson(JSON.stringify(value))
const filters={created_at_start:start,created_at_end:end},time_zone='Etc/UTC'
const feature={feature_id:'genai_incident_summarization',total_credits_used:8,total_use_count:4,total_proactive_credits_used:2,total_proactive_use_count:1}
const counts={range_start:d+'T00:00:00',total_incident_count:6,total_notifications:0,total_engaged_seconds:40}
test('PagerDuty separates each license capacity and native unlimited allocation without customer identity',()=>{
 const pts=pagerdutyLicenses(body({licenses:[{id:'P123',current_value:10,allocations_available:0,description:'private'},{id:'P456',current_value:2,allocations_available:null}]}))
 assert.deepEqual(pts.map(([id,v,s])=>[id,v,s?.resourceId]),[['allocated_seats','10','license/P123'],['available_seats','0','license/P123'],['seat_capacity','10','license/P123'],['allocated_seats','2','license/P456']])
 assert.equal(pts[3]?.[2]?.quotaLimitKind,'unlimited')
 for(const r of [{licenses:[],more:true},{licenses:[{id:'P123',current_value:1}]},{licenses:[{id:'P123',current_value:-1,allocations_available:1}]},{licenses:[{id:'P123',current_value:2,allocations_available:2},{id:'P123',current_value:2,allocations_available:2}]}])assert.throws(()=>pagerdutyLicenses(body(r)))
})
test('PagerDuty reads only bounded account-wide activity and preserves native feature zeros',()=>{
 const data=[feature,{...feature,feature_id:'genai_status_updates',total_credits_used:0,total_use_count:2,total_proactive_credits_used:0}]
 const a=pagerdutyAdvance(body({data,filters,time_zone}),d)
 assert.equal(a.find(([key])=>key==='daily_ai_credits')?.[1],'8');assert.equal(a.find(([key])=>key==='daily_ai_uses')?.[1],'6')
 assert.equal(a.find(([key,,s])=>key==='daily_feature_ai_credits'&&s?.resourceId==='feature/genai_status_updates')?.[1],'0')
 const p=pagerdutyIncidents(body({data:[counts],filters:{create_range_start:start,create_range_end:end},time_zone,aggregate_unit:'day'}),d)
 assert.ok(p.some(([key,v])=>key==='daily_notifications'&&v==='0'));assert.ok(p.every(([, ,s])=>s?.reportedDate===d))
 for(const bad of [{...filters,team_ids:['P123']},{...filters,created_at_end:start},{incident_created_at_start:start,incident_created_at_end:end}])assert.throws(()=>pagerdutyAdvance(body({data,filters:bad,time_zone}),d))
 for(const data of [[feature,feature],[{...feature,total_proactive_use_count:5}],[{...feature,total_use_count:'4'}]])assert.throws(()=>pagerdutyAdvance(body({data,filters,time_zone}),d))
 for(const r of [{data:[counts,counts]},{data:[{...counts,range_start:end}]},{data:[{...counts,service_id:'P123'}]},{data:[counts],more:true}])assert.throws(()=>pagerdutyIncidents(body({time_zone,filters,aggregate_unit:'day',...r}),d))
 assert.deepEqual(pagerdutyAdvance(body({data:[],filters,time_zone}),d),[])
 assert.deepEqual(pagerdutyIncidents(body({data:[],filters,time_zone,aggregate_unit:'day'}),d),[])
})

import {findProvider} from '../src/index.ts'
import {collectPagerdutyPage,pagerdutyLatestDate} from '../pagerduty/adapter.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
const at='2026-12-01T01:05:00Z',received='2026-12-01T01:06:00.000Z'
const manifest=findProvider('pagerduty')!
const credentials={apiKey:'test-pagerduty',site:'api.eu.pagerduty.com'}
const license={id:'P123456',role_group:'FullUser',name:'Business (Full User)',current_value:11,allocations_available:4}
function fixture(overrides:Record<string,unknown>={},oauth=false,calls:string[]=[]):typeof fetch{return async(input,init)=>{
 const url=new URL(String(input)),path=url.pathname,headers=new Headers(init?.headers);calls.push(path)
 assert.equal(url.origin,'https://'+credentials.site);assert.equal(url.search,'');assert.equal(init?.redirect,'manual')
 assert.equal(headers.get('authorization'),(oauth?'Bearer ':'Token token=')+credentials.apiKey)
 assert.equal(headers.get('accept'),'application/vnd.pagerduty+json;version=2')
 const kind=path==='/licenses'?'licenses':path==='/analytics/metrics/pd_advance_usage/features'?'ai':path==='/analytics/metrics/incidents/all'?'incidents':assert.fail('unexpected path')
 if(kind==='licenses'){assert.equal(init?.method,'GET');assert.equal(init?.body,undefined)}
 else {assert.ok(!oauth);assert.equal(init?.method,'POST');assert.equal(headers.get('content-type'),'application/json')
  assert.deepEqual(JSON.parse(String(init?.body)),{filters,time_zone,...(kind==='incidents'?{aggregate_unit:'day'}:{})})}
 const reports:Record<string,unknown>={licenses:{licenses:[license,{...license,id:'P456789',role_group:'Stakeholder',name:'private-name',current_value:0,allocations_available:null}]},
   ai:{data:[feature],filters,time_zone},incidents:{data:[counts],filters,time_zone,aggregate_unit:'day'}}
 const r=Object.hasOwn(overrides,kind)?overrides[kind]:reports[kind];return r instanceof Response?r:Response.json(r)
}}
test('PagerDuty normal snapshot uses exactly three fixed regional routes and retains only safe license resources and aggregate evidence',async()=>{
 const calls:string[]=[]
 const p=await collectPagerdutyPage(manifest,credentials,at,fixture({},false,calls),undefined,()=>received)
 assert.equal(new Set(calls).size,3);assert.equal(calls.length,3);assert.equal(p.error,undefined)
 assert.deepEqual(p.observations.filter(x=>x.metricId.endsWith('allocated_role_seats')).map(x=>[x.resourceId,x.value]),[['role/FullUser','11'],['role/Stakeholder','0']])
 assert.ok(p.resources?.some(r=>r.name==='Business (Full User)'));assert.ok(p.resources?.some(r=>r.id==='license/P456789'&&r.name==='P456789'))
 assert.ok(p.observations.every(x=>x.observedAt===received));assert.ok(!JSON.stringify(p).includes('private'))
 assert.deepEqual(await mapCostRecords('pagerduty','fixture',p.observations),[])
 assert.equal(pagerdutyLatestDate(Date.parse('2026-03-01T00:00:00Z')),'2026-02-27')
 const history=await collectPagerdutyPage(manifest,credentials,at,fixture(),d)
 assert.ok(history.observations.length);assert.ok(history.observations.every(x=>x.reportedDate===d&&x.periodStart===d+'T00:00:00.000Z'&&x.periodEnd==='2026-11-30T00:00:00.000Z'))
 assert.equal(history.resources,undefined);assert.equal(history.refreshMetricIds,undefined)
 await assert.rejects(collectPagerdutyPage(manifest,credentials,at,fixture(),'2026-11-30'),{code:'invalid_timestamp'})
})
test('PagerDuty browser grant is confined to licenses and retains no unverified history',async()=>{
 const calls:string[]=[]
 const p=await collectPagerdutyPage(manifest,credentials,at,fixture({},true,calls),undefined,undefined,'oauth')
 assert.deepEqual(calls,['/licenses']);assert.ok(p.observations.every(x=>x.metricId.includes('seat')))
 assert.ok(p.sources?.some(s=>s.id==='pagerduty-advance-usage'&&s.error==='unauthorized'))
 await assert.rejects(collectPagerdutyPage(manifest,credentials,at,fixture({},true,calls),d,undefined,'oauth'),{code:'unauthorized'})
 assert.deepEqual(calls,['/licenses'])
})
test('PagerDuty distinct sources fail independently and empty analytics preserve unknown activity',async()=>{
 const empty=await collectPagerdutyPage(manifest,credentials,at,fixture({licenses:{licenses:[]},incidents:{data:[],aggregate_unit:'day',time_zone,filters},ai:{data:[],time_zone,filters}}))
 assert.deepEqual(empty.observations,[]);assert.ok(empty.refreshMetricIds?.includes('pagerduty.allocated_seats'));assert.ok(!empty.refreshMetricIds?.includes('pagerduty.daily_ai_credits'))
 const p=await collectPagerdutyPage(manifest,credentials,at,fixture({licenses:{licenses:[],has_more:true},ai:new Response(null,{status:429,headers:{'retry-after':'42'}})}))
 assert.equal(p.error,'rate_limited');assert.ok(p.retryAt);assert.ok(p.observations.every(x=>x.metricId.startsWith('pagerduty.daily_')))
 assert.ok(!p.refreshMetricIds?.includes('pagerduty.allocated_seats'));assert.equal(p.completedResourcePrefixes,undefined)
 const manual=await collectPagerdutyPage(manifest,credentials,at,fixture({ai:new Response(null,{status:403}),incidents:new Response(null,{status:403})}))
 assert.equal(manual.error,undefined);assert.ok(manual.observations.every(x=>x.metricId.includes('seat')))
})

test('PagerDuty withholds account AI totals when caller-wide team visibility cannot be established',async()=>{
 const p=await collectPagerdutyPage(manifest,credentials,at,fixture({incidents:new Response(null,{status:403})}))
 assert.ok(!p.refreshMetricIds?.includes('pagerduty.daily_ai_credits'))
 assert.ok(!p.observations.some(x=>x.metricId==='pagerduty.daily_ai_credits'))
 const feature=p.observations.find(x=>x.metricId==='pagerduty.daily_feature_ai_credits')
 assert.deepEqual([feature?.value,feature?.coverage,feature?.completeness],['8','resource','unknown'])
 const empty=await collectPagerdutyPage(manifest,credentials,at,fixture({incidents:{data:[],filters,time_zone,aggregate_unit:'day'}}))
 assert.ok(empty.observations.some(x=>x.metricId==='pagerduty.daily_ai_credits'))
})
