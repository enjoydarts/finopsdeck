import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectProviderPage,collectProviderHistory} from '../src/index.ts'

const now='2026-12-01T15:00:00.000Z', day='2026-11-30', credentials={apiKey:'test-read-only'}
const child={id:42,username:'synthetic-child',email:'private@example.invalid',region:'global',disabled:false}
const globalStats=[{date:day,stats:[{metrics:{requests:30,processed:29,clicks:0}}]}]
const childStats=[{date:day,stats:[{type:'subuser',name:child.username,metrics:{requests:7}}]}]
const bodies:Record<string,unknown>={
 '/v3/user/credits':{used:12,total:30,remain:18,overage:0,last_reset:'2026-11-01',next_reset:'2026-12-01',reset_frequency:'monthly'},
 '/v3/user/account':{type:'paid',reputation:99.4},'/v3/stats':globalStats,
 '/v3/marketing/contacts/count':{contact_count:50,billable_count:52,billable_breakdown:{total:3,breakdown:{42:3}}},
 '/v3/subusers':[child],'/v3/subusers/stats':childStats,
 '/v3/subusers/synthetic-child/credits':{type:'unlimited',remain:null,used:null,total:null,reset_frequency:null}
}
function fixture(changes:Record<string,unknown>={},calls:URL[]=[],origin='https://api.sendgrid.com'):typeof fetch{
 return async(input,init)=>{
  const url=new URL(String(input));calls.push(url);assert.equal(url.origin,origin);assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer test-read-only')
  const value=Object.hasOwn(changes,url.pathname)?changes[url.pathname]:bodies[url.pathname];assert.notEqual(value,undefined,url.pathname)
  return value instanceof Response?value:Response.json(value)
 }
}
test('SendGrid separates current account credits, contact billing counts and child traffic from native account-local dates',async()=>{
 const urls:URL[]=[];const p=await collectProviderPage('sendgrid',credentials,now,undefined,fixture({},urls))
 const find=(name:string,scope='account')=>p.observations.find(x=>x.metricId==='sendgrid.'+name&&x.resourceId===scope)
 assert.equal(p.error,undefined);assert.equal(find('overdrawn_credits')?.value,'0');assert.equal(find('billable_contacts')?.value,'52')
 assert.equal(find('subuser_billable_contacts','subuser/42')?.value,'3');assert.equal(find('account_paid')?.value,'1');assert.equal(find('sender_reputation')?.value,'99.4')
 assert.deepEqual([find('daily_requests')?.value,find('daily_requests')?.reportedDate,find('daily_requests')?.periodStart],['30',day,undefined]);assert.equal(find('daily_delivered'),undefined)
 assert.equal(find('subuser_daily_requests','subuser/42')?.value,'7');assert.equal(find('subuser_credits_unlimited','subuser/42')?.value,'1')
 assert.ok(!JSON.stringify(p).includes(child.username));assert.ok(!JSON.stringify(p).includes(child.email));assert.ok(!p.observations.some(x=>x.kind==='cost'))
 assert.equal(urls.find(u=>u.pathname.endsWith('subusers/stats'))?.searchParams.get('subusers'),child.username)
})
test('SendGrid preserves independent sources on invalid parent or child reports and respects regional access',async()=>{
 const urls:URL[]=[];const p=await collectProviderPage('sendgrid',{...credentials,region:'eu'},now,undefined,fixture({'/v3/user/account':{type:'paid',success:false},'/v3/stats':[{date:day,stats:[{name:'wrong',metrics:{requests:999}}]}]},urls,'https://api.eu.sendgrid.com'))
 assert.ok(!p.observations.some(p=>p.metricId==='sendgrid.account_paid'||p.metricId==='sendgrid.daily_requests'));assert.ok(p.observations.some(p=>p.metricId==='sendgrid.emails_used'))
 assert.ok(!urls.some(u=>u.pathname.includes('marketing')||u.pathname.includes('synthetic-child')||u.pathname==='/v3/subusers/stats'))
})
test('SendGrid history reads native-date activity only; latest possibly-open local day is withheld',async()=>{
 const urls:URL[]=[];const p=await collectProviderHistory('sendgrid',credentials,day,now,fixture({},urls));assert.ok(p.observations.length)
 assert.ok(p.observations.every(p=>p.reportedDate===day&&!p.periodStart&&!p.periodEnd));assert.ok(urls.every(u=>!u.pathname.includes('credits')&&!u.pathname.includes('marketing')&&!u.pathname.includes('/user/')))
 const early=await collectProviderHistory('sendgrid',credentials,day,'2026-12-01T01:00:00Z',fixture({},[])).catch(e=>e)
 assert.ok(early.code==='invalid_timestamp'||early.observations?.length===0)
})
test('SendGrid rejects duplicated inventory and malformed quotas without inferring totals or publishing child figures',async()=>{
 const p=await collectProviderPage('sendgrid',credentials,now,undefined,fixture({'/v3/subusers':[child,child],'/v3/user/credits':{used:'12',overage:0}}));assert.equal(p.error,'invalid_response')
 assert.ok(!p.observations.some(x=>['sendgrid.emails_used','sendgrid.subuser_daily_requests','sendgrid.visible_subusers'].includes(x.metricId)))
 assert.ok(p.observations.some(x=>x.metricId==='sendgrid.billable_contacts'));assert.ok(!p.refreshMetricIds?.includes('sendgrid.emails_used'))
})
test('SendGrid completes all fifteen normal subusers via bounded same-day jobs and rejects a changed roster before fetching details',async()=>{
 const children=Array.from({length:15},(_,i)=>({...child,id:i+1,username:'sub'+i}));let seen=0;const calls:string[]=[],owners=new Set<string>()
 const f:typeof fetch=async(input,init)=>{
  const u=new URL(String(input));calls.push(u.pathname)
  if(u.pathname==='/v3/subusers')return Response.json(children)
  if(u.pathname==='/v3/subusers/stats')return Response.json([{date:day,stats:u.searchParams.getAll('subusers').map(name=>({name,type:'subuser',metrics:{requests:1}}))}])
  if(u.pathname.startsWith('/v3/subusers/')){assert.ok(!owners.has(u.pathname));owners.add(u.pathname);return Response.json(bodies['/v3/subusers/synthetic-child/credits'])}
  return fixture()(input,init)
 }
 const a=await collectProviderPage('sendgrid',credentials,now,undefined,f);seen=calls.length
 assert.ok(a.nextCursor);assert.ok(!a.nextCursor.includes('sub0'));assert.deepEqual(a.completedResourcePrefixes,['subuser/']);assert.equal(a.resources?.length,15);assert.ok(seen<=16)
 const b=await collectProviderPage('sendgrid',credentials,'2026-12-02T15:00:00Z',a.nextCursor,f)
 assert.equal(b.nextCursor,undefined);assert.equal(b.resources,undefined);assert.ok(calls.length-seen<=16);assert.equal(owners.size,15);assert.equal(calls.filter(p=>p==='/v3/user/credits').length,1)
 const rows=[...a.observations,...b.observations].filter(o=>o.metricId==='sendgrid.subuser_daily_requests');assert.equal(rows.length,15);assert.ok(rows.every(o=>o.reportedDate===day));assert.equal(new Set(rows.map(o=>o.resourceId)).size,15)
 children[0]!.username='reassigned';await assert.rejects(collectProviderPage('sendgrid',credentials,now,a.nextCursor,f),{code:'unsupported_cursor'})
})
test('SendGrid refreshes only established accounts and child groups and treats optional contact permission as source-local',async()=>{
 const another={...child,id:77,username:'unreported'}
 const p=await collectProviderPage('sendgrid',credentials,now,undefined,fixture({'/v3/subusers':[child,another],'/v3/subusers/unreported/credits':bodies['/v3/subusers/synthetic-child/credits'],
  '/v3/marketing/contacts/count':new Response(null,{status:403}),'/v3/stats':[]}))
 assert.equal(p.error,undefined);assert.equal(p.sources?.find(s=>s.id==='sendgrid-contacts')?.error,'unauthorized')
 assert.ok(p.refreshMetricIds?.includes('sendgrid.email_limit'))
 const refreshed=(id:string,key:string)=>p.refreshResourceMetrics?.some(r=>r.resourceId===id&&r.metricIds.includes('sendgrid.'+key))
 assert.ok(refreshed('account','emails_used'));assert.ok(refreshed('account','account_paid'));assert.ok(refreshed('account','daily_delivered'))
 assert.ok(refreshed('subuser/42','subuser_daily_requests'));assert.ok(!refreshed('subuser/77','subuser_daily_requests'));assert.ok(!refreshed('account','billable_contacts'))
})
test('SendGrid rejects malformed envelopes and withholds incomplete or missing subuser activity proof',async()=>{
 const p=await collectProviderPage('sendgrid',credentials,now,undefined,fixture({'/v3/user/credits':{},'/v3/marketing/contacts/count':{billable_breakdown:{total:4,breakdown:{42:3}}},'/v3/subusers/stats':[{date:day,stats:[{name:'other',type:'subuser',metrics:{requests:23}}]}]}))
 assert.equal(p.error,'invalid_response');assert.ok(!p.refreshMetricIds?.includes('sendgrid.email_limit'));assert.ok(!p.refreshResourceMetrics?.some(r=>r.metricIds.some(k=>k.includes('billable_contacts')||k.includes('daily_requests')&&r.resourceId==='subuser/42')))
 assert.ok(p.observations.some(o=>o.metricId==='sendgrid.daily_requests'));assert.ok(!p.observations.some(o=>o.metricId==='sendgrid.subuser_daily_requests'))
})
test('SendGrid records forbidden inventory without breaking authorized account reports and keeps critical server failures visible',async()=>{
 for(const status of [403,500]){
  const p=await collectProviderPage('sendgrid',credentials,now,undefined,fixture({'/v3/subusers':new Response(null,{status})}))
  assert.equal(p.error,status===403?undefined:'upstream_error');assert.equal(p.sources?.find(s=>s.id==='sendgrid-subusers')?.status,'unavailable')
  assert.equal(p.resources,undefined);assert.equal(p.completedResourcePrefixes,undefined);assert.ok(p.observations.some(o=>o.metricId==='sendgrid.emails_used'))
 }
})
test('SendGrid withholds a 300-row unterminated roster, but paginates 100 complete members in historical groups without replaying the account day',async()=>{
 const many=Array.from({length:300},(_,i)=>({...child,id:i+1,username:'sub'+(i+1)}));const calls:URL[]=[];let count=300
 const f:typeof fetch=async(input,init)=>{const u=new URL(String(input));calls.push(u)
  if(u.pathname==='/v3/subusers'){const offset=Number(u.searchParams.get('offset'));assert.equal(u.searchParams.get('include_region'),'true');return Response.json(many.slice(offset,Math.min(count,offset+100)))}
  if(u.pathname==='/v3/subusers/stats')return Response.json([{date:day,stats:u.searchParams.getAll('subusers').map(name=>({type:'subuser',name,metrics:{processed:0}}))}])
  return fixture()(input,init)
 }
 const capped=await collectProviderPage('sendgrid',credentials,now,undefined,f);assert.equal(capped.error,'response_too_large');assert.equal(capped.resources,undefined);assert.ok(!capped.observations.some(o=>o.metricId==='sendgrid.visible_subusers'))
 count=100;calls.length=0;const p=await collectProviderHistory('sendgrid',credentials,day,now,f);assert.ok(p.nextCursor);assert.ok(calls.length<=16)
 const q=await collectProviderHistory('sendgrid',credentials,day,now,f,p.nextCursor);assert.equal(q.nextCursor,undefined)
 const seen=[...p.observations,...q.observations].filter(x=>x.metricId==='sendgrid.subuser_daily_processed')
 assert.equal(seen.length,100);assert.equal(new Set(seen.map(r=>r.resourceId)).size,100);assert.ok(seen.every(o=>o.value==='0'&&o.reportedDate===day));assert.equal(calls.filter(u=>u.pathname==='/v3/stats').length,1)
 assert.equal(q.resources,undefined);assert.equal(q.refreshResourceMetrics,undefined)
})
