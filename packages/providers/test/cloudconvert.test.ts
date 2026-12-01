import {test} from 'node:test'
import assert from 'node:assert/strict'
import {collectProviderPage} from '../src/index.ts'
const at='2026-12-01T12:00:00.000Z',base='https://api.cloudconvert.com',creds={apiKey:'fixture-key'}
const task=(i:number,status='finished',extra:Record<string,unknown>={})=>({id:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`,operation:'convert',status,
 created_at:'2026-12-01T10:00:00Z',started_at:status==='waiting'?null:'2026-12-01T10:01:00.250Z',ended_at:status==='finished'?'2026-12-01T10:01:08.500Z':null,credits:status==='finished'?7:null,
 payload:{private:'sensitive-credential'},result:{files:[{filename:'private-customer.pdf',url:'https://files.example.invalid/signed'}]},...extra})
const job=(i:number,status='finished')=>({id:task(i).id,tag:'sensitive-job-tag',status})
const profile={data:{id:123,credits:0,email:'member@example.invalid',username:'private-user'}}
function page(type:'tasks'|'jobs',rows:unknown[],n=1,more=false){
 const path=base+'/v2/'+type,link=(k:number)=>path+'?page='+k
 return {data:rows,links:{first:link(1),last:null,prev:n===1?null:link(n-1),next:more?link(n+1):null},
 meta:{current_page:n,per_page:100,from:rows.length?(n-1)*100+1:null,to:rows.length?(n-1)*100+rows.length:null,path}}
}
function fixture(overrides:Record<string,unknown>={},calls:URL[]=[]):typeof fetch{return async(input,init)=>{
 const u=new URL(String(input));calls.push(u);assert.equal(u.origin,base);assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual');assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+creds.apiKey)
 const k=u.pathname.split('/').at(-1)!,n=Number(u.searchParams.get('page')??'1');if(k!=='me'){assert.deepEqual([...u.searchParams.keys()].sort(),['page','per_page']);assert.equal(u.searchParams.get('per_page'),'100')}
 const defaults:Record<string,unknown>={me:profile,jobs:page('jobs',[job(1),job(2,'waiting')]),tasks:page('tasks',[task(1),task(2,'finished',{credits:0,operation:'import/s3'}),task(3,'processing',{operation:'export/url'})])}
 const v=overrides[k+n]??overrides[k]??defaults[k];if(v instanceof Response)return v;assert.ok(v);return Response.json(v)
}}
test('CloudConvert keeps retained job and task scope, explicit credit zero and elapsed execution separate from money',async()=>{
 const p=await collectProviderPage('cloudconvert',creds,at,undefined,fixture()),find=(k:string,id='account')=>p.observations.find(o=>o.metricId==='cloudconvert.'+k&&o.resourceId===id)
 assert.equal(p.error,undefined);assert.equal(find('remaining_credits')?.value,'0');assert.equal(find('visible_jobs')?.value,'2');assert.equal(find('finished_jobs')?.value,'1');assert.equal(find('visible_tasks')?.value,'3');assert.equal(find('finished_tasks')?.value,'2')
 assert.deepEqual([find('finished_task_credits')?.value,find('finished_task_duration_seconds')?.value],['7','16.5']);assert.equal(find('operation_finished_task_credits','operation/import')?.value,'0')
 assert.ok(!p.observations.some(o=>o.kind==='cost'||o.periodStart||o.periodEnd));assert.ok(!/private-|sensitive-|example.invalid/.test(JSON.stringify(p)))
})
test('CloudConvert validates numbered continuation and retains independent grants on HTTP errors and repeated or foreign pages',async()=>{
 const rows=Array.from({length:100},(_,i)=>job(i+1)),first=page('jobs',rows,1,true);const calls:URL[]=[]
 const ok=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({jobs1:first,jobs2:page('jobs',[job(101)],2)},calls));assert.equal(ok.observations.find(o=>o.metricId==='cloudconvert.visible_jobs')?.value,'101')
 const f={...first,links:{...first.links,next:'https://untrusted.example.invalid/v2/jobs?page=2'}}
 const bad=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({jobs:f,tasks:new Response(null,{status:403})}));assert.equal(bad.error,'invalid_response');assert.ok(bad.observations.every(o=>o.metricId==='cloudconvert.remaining_credits'));assert.equal(bad.sources?.find(x=>x.id==='cloudconvert-tasks')?.error,'unauthorized')
 const dup=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({jobs1:first,jobs2:page('jobs',[job(1)],2)}));assert.equal(dup.error,'invalid_response');assert.ok(!dup.refreshMetricIds?.includes('cloudconvert.visible_jobs'))
})
test('CloudConvert preserves valid retained counts when one finished row lacks credits or timing and never estimates missing values',async()=>{
 const p=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({tasks:page('tasks',[task(1),task(2,'finished',{credits:null,started_at:null,operation:'new/private-tag'})])}))
 const find=(k:string,id='account')=>p.observations.find(o=>o.metricId==='cloudconvert.'+k&&o.resourceId===id)
 assert.equal(find('finished_tasks')?.value,'2');assert.equal(find('finished_task_credits'),undefined);assert.equal(find('finished_task_duration_seconds'),undefined);assert.equal(find('operation_finished_task_credits','operation/convert')?.value,'7');assert.ok(!JSON.stringify(p).includes('private-tag'))
})
test('CloudConvert keeps a user.read-only credential healthy and never publishes a fake zero or refresh on a failed balance',async()=>{
 const p=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({jobs:new Response(null,{status:403}),tasks:new Response(null,{status:403})}));assert.equal(p.error,undefined);assert.equal(p.observations.length,1);assert.equal(p.sources?.find(s=>s.id==='cloudconvert-task-credits')?.status,'unavailable')
 const q=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({me:{...profile,error:'denied'},jobs:page('jobs',[]),tasks:page('tasks',[])}));assert.equal(q.error,'invalid_response');assert.ok(!q.observations.some(o=>o.metricId==='cloudconvert.remaining_credits'));assert.ok(!q.refreshMetricIds?.includes('cloudconvert.remaining_credits'))
})
test('CloudConvert grant binds only a positive native user ID and rejects unsafe numeric coercion',async()=>{
 const {cloudConvertUserId}=await import('../cloudconvert/data.ts'),{parseLosslessJson}=await import('../../plugin-sdk/src/index.ts')
 assert.equal(cloudConvertUserId(parseLosslessJson('{"data":{"id":9007199254740993,"credits":0}}')),'9007199254740993')
 assert.equal(cloudConvertUserId({data:{id:'27'}}),'27');assert.equal(cloudConvertUserId({data:{id:27}}),'27')
 for(const id of ['member@example.invalid','0004',0,3.5,Number.MAX_SAFE_INTEGER+2,null])assert.throws(()=>cloudConvertUserId({data:{id}}),{code:'invalid_response'})
 assert.throws(()=>cloudConvertUserId({data:{id:'27'},error:'denied'}),{code:'invalid_response'})
 const wallet=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({me:{data:{id:'opaque-user-123',credits:4}}}))
 assert.equal(wallet.observations.find(o=>o.metricId==='cloudconvert.remaining_credits')?.value,'4')
})
test('CloudConvert withholds a six-page unterminated result and rejects transport or metadata truncation independently',async()=>{
 const pages:Record<string,unknown>={};for(let n=1;n<=6;n++)pages['jobs'+n]=page('jobs',Array.from({length:100},(_,i)=>job((n-1)*100+i+1)),n,true)
 const p=await collectProviderPage('cloudconvert',creds,at,undefined,fixture(pages));assert.equal(p.error,'response_too_large');assert.ok(!p.observations.some(o=>o.metricId==='cloudconvert.visible_jobs'));assert.ok(p.observations.some(o=>o.metricId==='cloudconvert.visible_tasks'))
 const q=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({tasks:{...page('tasks',[]),partial:true}}));assert.equal(q.sources?.find(s=>s.id==='cloudconvert-tasks')?.status,'unavailable');assert.ok(!q.refreshMetricIds?.includes('cloudconvert.visible_tasks'))
})
test('CloudConvert duration uses exact native fractions, keeps malformed time and anomalous credits from erasing valid counters',async()=>{
 const a=task(1,'finished',{started_at:'2026-12-01T10:01:00.000000002Z',ended_at:'2026-12-01T10:01:00.000000005Z'}),b=task(2,'finished',{operation:'import/url',credits:-5,ended_at:null})
 const p=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({tasks:page('tasks',[a,b])}));assert.equal(p.error,'invalid_response')
 assert.equal(p.observations.find(o=>o.metricId==='cloudconvert.finished_tasks')?.value,'2');assert.equal(p.observations.find(o=>o.metricId==='cloudconvert.operation_finished_task_duration_seconds'&&o.resourceId==='operation/convert')?.value,'0.000000003');assert.ok(!p.observations.some(o=>o.metricId==='cloudconvert.finished_task_duration_seconds'))
})

test('CloudConvert validates OAuth identity before reading work and honors the actual grant scopes',async()=>{
 const {collectCloudConvertPage}=await import('../cloudconvert/adapter.ts'),{findProvider}=await import('../src/catalog.ts')
 const m=findProvider('cloudconvert')!
 for(const denied of [{id:124,credits:4},{credits:4},{id:'not-a-native-identity',credits:4}]){
  const calls:URL[]=[]
  await assert.rejects(collectCloudConvertPage(m,creds,at,fixture({me:{data:denied}},calls),undefined,{expectedUserId:'123',taskAccess:true}),
   (e:any)=>e.code==='unauthorized'&&e.sources?.some((s:any)=>s.id==='cloudconvert-user'&&s.status==='unavailable'))
  assert.deepEqual(calls.map(u=>u.pathname),['/v2/users/me'])
 }
 const calls:URL[]=[],p=await collectCloudConvertPage(m,creds,at,fixture({},calls),undefined,{expectedUserId:'123',taskAccess:false})
 assert.deepEqual(calls.map(u=>u.pathname),['/v2/users/me']);assert.equal(p.error,undefined);assert.deepEqual(p.refreshMetricIds,['cloudconvert.remaining_credits'])
 assert.equal(p.sources?.filter(s=>s.status==='unavailable'&&s.error==='unauthorized').length,4)
 const joined:URL[]=[];let walletRead=false
 const initial=fixture({},joined),guard:typeof fetch=async(input,init)=>{
  if(String(input).includes('/users/me')){const res=await initial(input,init);walletRead=true;return res}
  assert.ok(walletRead);return initial(input,init)
 }
 const granted=await collectCloudConvertPage(m,creds,at,guard,undefined,{expectedUserId:'123',taskAccess:true})
 assert.equal(granted.observations.find(o=>o.metricId==='cloudconvert.visible_tasks')?.value,'3')
})
test('CloudConvert rejects list evidence dated after receipt or in a contradictory lifecycle order',async()=>{
 for(const dates of [{created_at:'2099-02-01T00:00:00Z'},{ended_at:'2026-12-01T09:00:00Z'},{started_at:'2099-02-01T00:00:00Z'}]){
  const p=await collectProviderPage('cloudconvert',creds,at,undefined,fixture({jobs:page('jobs',[{...job(2),...dates,created_at:dates.created_at??'2026-12-01T10:00:00Z'}]),tasks:page('tasks',[task(1,'finished',dates)])}))
  for(const key of ['visible_tasks','visible_jobs','finished_task_credits']){assert.ok(!p.observations.some(o=>o.metricId==='cloudconvert.'+key));assert.ok(!p.refreshMetricIds?.includes('cloudconvert.'+key))}
  assert.equal(p.error,'invalid_response');assert.ok(p.observations.some(o=>o.metricId==='cloudconvert.remaining_credits'))
 }
})
