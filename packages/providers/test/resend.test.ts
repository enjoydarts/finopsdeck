import {test} from 'node:test'
import assert from 'node:assert/strict'
import {collectProviderPage,collectProviderHistory} from '../src/index.ts'
const at='2026-12-01T14:00:00.000Z',day='2026-11-30',id='d91cd9bd-1176-4f47-2a4b-fce2d5399cbf'
const fields='received delivered complained suppressed bounced bounced_transient bounced_permanent bounced_undetermined opened clicked unsubscribed delivery_delayed failed sent unique_opened unique_clicked delivery_rate open_rate click_rate bounce_rate complaint_rate unsubscribe_rate'.split(' ')
const values={...Object.fromEntries(fields.map(key=>[key,0])),sent:8,delivered:8,received:8,opened:12,unique_opened:4,delivery_rate:100,open_rate:50}
const usage={object:'usage',emails:{
 daily:{used:9,sent:8,received:1,limit:null,resets_at:'2026-12-01T17:33:03Z'},
 monthly:{used:13,sent:12,received:1,limit:100,resets_at:'2027-01-01T00:00:00Z'}},
 contacts:{used:4,limit:50},broadcasts:{used:1,limit:null},segments:{used:0,limit:null},domains:{used:1,limit:0},
 ai_credits:{used:11,limit:100,next_increase_at:'2026-12-01T14:00:12.500Z'},
 automation_runs:{used:14,limit:13,resets_at:'2026-12-12T09:15:00Z'},rate_limit:{limit:20,duration:'1000ms'}}
function metrics(domain:boolean,d=day){return {object:'metrics',start_date:d+'T00:00:00.000Z',end_date:d+'T00:00:00.000Z',granularity:'daily',
 metrics:fields,dimensions:domain?['period','domain']:['period'],totals:values,data:[{period:d,...(domain?{domain_id:id,domain_name:'private.example'}:{}),...values}]}}
function read(bodies:{usage?:unknown;account?:unknown;domain?:unknown}={},date=day,calls:string[]=[]):typeof fetch{
 return async(input,init)=>{
  const u=new URL(String(input));assert.equal(u.origin,'https://api.resend.com');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer re_fixture');calls.push(u.pathname)
  const source=u.pathname==='/usage'?'usage':u.searchParams.get('dimensions')==='period,domain'?'domain':'account'
  if(source==='usage')assert.equal(u.search,'')
  else{
   assert.equal(u.pathname,'/emails/metrics')
   assert.deepEqual(Object.fromEntries(u.searchParams),{start_date:date,end_date:date,timezone:'UTC',granularity:'daily',dimensions:source==='domain'?'period,domain':'period'})
  }
  const data=bodies[source]??(source==='usage'?usage:metrics(source==='domain',date))
  return data instanceof Response?data:Response.json(data)
 }
}
const creds={apiKey:'re_fixture'}
test('Resend separates team quotas and native resets from accepted-for-processing daily and domain metrics',async()=>{
 const p=await collectProviderPage('resend',creds,at,undefined,read())
 const find=(key:string)=>p.observations.find(x=>x.metricId==='resend.'+key)
 assert.equal(p.error,undefined)
 assert.deepEqual([find('daily_emails')?.value,find('daily_received')?.value,find('metrics_daily_received')?.value],['9','1','8'])
 assert.equal(find('daily_limit')?.quotaLimitKind,'unlimited');assert.equal(find('daily_remaining'),undefined)
 assert.deepEqual([find('monthly_emails')?.periodStart,find('monthly_emails')?.periodEnd],['2026-12-01T00:00:00.000Z','2027-01-01T00:00:00.000Z'])
 assert.equal(find('domains_limit')?.value,'0');assert.equal(find('domains_limit')?.quotaLimitKind,undefined)
 assert.equal(find('automation_runs_remaining')?.value,'0');assert.equal(find('automation_runs_used')?.resetAt,'2026-12-12T09:15:00.000Z')
 assert.equal(find('ai_credit_next_increase_seconds')?.value,'12.5');assert.equal(find('ai_credits_used')?.resetAt,undefined)
 assert.equal(find('rate_limit_duration_ms')?.value,'1000');assert.equal(find('rate_limit_requests')?.unit,'requests')
 assert.equal(find('metrics_daily_open_rate')?.unit,'percent');assert.equal(find('domain_metrics_daily_sent')?.resourceId,'domain/'+id)
 assert.ok(!JSON.stringify(p).includes('private.example'))
 assert.ok(!p.observations.some(o=>o.kind==='cost'))
})
test('Resend history reads only two aggregate endpoints, preserves unreported domains and rejects a retention-clamped day',async()=>{
 const calls:string[]=[],d='2026-11-08'
 const p=await collectProviderHistory('resend',creds,d,at,read({domain:{...metrics(true,d),data:[{...metrics(true,d).data[0],period:day}]}},d,calls))
 assert.deepEqual(calls,['/emails/metrics','/emails/metrics'])
 assert.equal(p.observations.length,22)
 assert.ok(p.observations.every(o=>o.resourceId==='account'&&o.reportedDate===d&&o.periodEnd==='2026-11-09T00:00:00.000Z'))
 assert.equal(p.sources?.find(s=>s.id==='resend-domain-metrics')?.status,'unavailable')
 const clamped={...metrics(false,d),start_date:day+'T00:00:00Z'}
 await assert.rejects(collectProviderHistory('resend',creds,d,at,read({account:clamped,domain:clamped},d)),{code:'invalid_response'})
})
test('Resend omits zeroes for missing counters, rejects overlapping domain rows, error and partial transports',async()=>{
 const wrong={...usage,emails:{...usage.emails,monthly:{...usage.emails.monthly,used:'13'}}}
 const p=await collectProviderPage('resend',creds,at,undefined,read({usage:wrong,domain:{...metrics(true),data:[...metrics(true).data,...metrics(true).data]}}))
 assert.ok(p.observations.every(o=>o.metricId.startsWith('resend.metrics_daily_')))
 for(const partial of [Response.json(metrics(false),{status:206}),Response.json(metrics(false),{headers:{link:'<https://elsewhere.example>; rel="next"'}}),
    Response.json({...metrics(false),isIncomplete:true}),Response.json({...metrics(false),totals:{...values,opened:null}})]){
  await assert.rejects(collectProviderHistory('resend',creds,day,at,read({account:partial,domain:new Response(null,{status:403})})),{code:'invalid_response'})
 }
})
test('Resend closed-day validation keeps dates fixed at UTC midnight and distinguishes confirmed zero from absence',async()=>{
 const zero=Object.fromEntries(fields.map(key=>[key,0]))
 const empty=(domain:boolean)=>({...metrics(domain),totals:zero,data:[]})
 const p=await collectProviderHistory('resend',creds,day,at,read({account:empty(false),domain:empty(true)}),undefined,()=>'2026-12-02T00:00:00Z')
 assert.equal(p.observations.length,22)
 assert.ok(p.observations.every(o=>o.value==='0'&&o.coverage==='account'&&o.reportedDate===day&&o.observedAt==='2026-12-02T00:00:00.000Z'))
 assert.equal(p.sources?.find(s=>s.id==='resend-domain-metrics')?.status,'no_data')
 for(const input of ['2026-11-31','2026-12-01']){
  await assert.rejects(collectProviderHistory('resend',creds,input,at,async()=>{throw new Error('unexpected request')}),{code:'invalid_timestamp'})
 }
})
test('Resend confines quota replacements to returned families and rejects contradictory resets, scope and incomplete counts',async()=>{
 const {ai_credits,...partial}=usage
 const p=await collectProviderPage('resend',creds,at,undefined,read({usage:partial}))
 assert.ok(!p.observations.some(o=>o.metricId.includes('ai_credit')))
 assert.ok(!p.refreshResourceMetrics?.some(r=>r.metricIds.some(id=>id.includes('ai_credit'))))
 for(const offset of ['2026-11-01T00:00:00Z','2026-12-03T00:00:00Z','2026-12-01T17:33:03.000001Z']){
  const q={...usage,emails:{...usage.emails,daily:{...usage.emails.daily,resets_at:offset}}}
  const p=await collectProviderPage('resend',creds,at,undefined,read({usage:q}))
  assert.equal(p.sources?.find(s=>s.id==='resend-team-usage')?.error,'invalid_response')
  assert.equal(p.observations.length,44)
 }
 const shadow={...metrics(false),data:[{...metrics(false).data[0],domain_id:id}]}
 const mismatch={...metrics(true),totals:{...values,delivered:99}}
 await assert.rejects(collectProviderHistory('resend',creds,day,at,read({account:shadow,domain:mismatch})),{code:'invalid_response'})
})
