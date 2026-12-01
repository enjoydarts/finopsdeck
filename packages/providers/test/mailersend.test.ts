import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {collectMailersendAccountReports,collectMailersendResourcePage,listMailersendResources} from '../mailersend/adapter.ts'
const manifest=findProvider('mailersend')!,token={apiKey:'fixture'},at='2026-12-01T12:00:00.000Z'
const account={data:{name:'Private name',status:'approved',plan_type:'free',data_retention_days:7,
  emails:{sent:5,received:2,limit:-1},resources:{domains:{used:2,limit:3},users:{used:1,limit:-1},free_accountant_seat:{used:0,limit:0}},
  rate_limits:{general:60},addons:{sms:{sent:3,received:0,limit:5},whatsapp:null,domain_spaces:2,data_retention_days:30}}}
function analytical(url:URL){const first=String(Date.parse(url.searchParams.get('date_from')!)/1000),last=String(Date.parse(url.searchParams.get('date_to')!)/1000)
  return {data:{date_from:first,date_to:last,group_by:'days',stats:[{date:first,...Object.fromEntries(url.searchParams.getAll('event[]').map(k=>[k,k==='sent'?2:0]))}]}}}
const fetcher:typeof fetch=async(input,init)=>{
  const url=new URL(String(input));assert.equal(url.origin,'https://api.mailersend.com');assert.equal(init?.method,'GET')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture')
  if(url.pathname==='/v1/account')return Response.json(account)
  if(url.pathname==='/v1/api-quota')return Response.json({quota:50,remaining:49,reset:'2026-12-02T00:00:00Z'})
  if(url.pathname==='/v1/domains')return Response.json({data:[{id:'id1',name:'private.example',is_verified:true,is_sending_paused:false,
    domain_stats:{total:100,sent:70},not_queued_messages_count:1}],links:{first:'http://www.mailersend.io/api/v1/domains?page=1',last:'http://www.mailersend.io/api/v1/domains?page=1',prev:null,next:null},
    meta:{current_page:1,from:1,to:1,per_page:10,total:1,last_page:1}})
  assert.equal(url.pathname,'/v1/analytics/date');return Response.json(analytical(url))
}
test('MailerSend preserves independent account and domain scopes, declared unlimited and actual reset',async()=>{
  const page=await collectMailersendAccountReports(manifest,token,at,{fetcher})
  const get=(k:string,r:string)=>page.observations.find(p=>p.metricId==='mailersend.'+k&&p.resourceId===r)
  assert.equal(get('daily_requests_remaining','account')?.value,'49')
  assert.equal(get('daily_request_limit','account')?.periodStart,'2026-12-01T00:00:00.000Z')
  assert.equal(get('cycle_limit','channel/email')?.quotaLimitKind,'unlimited')
  assert.equal(get('cycle_usage','channel/email')?.value,'7');assert.equal(get('cycle_usage','channel/email')?.periodStart,undefined)
  assert.equal(get('purchased_retention_days','addon/data_retention_days')?.unit,'days')
  const inv=await listMailersendResources(manifest,token,at,fetcher)
  assert.deepEqual(inv.completedResourcePrefixes,['domain/']);assert.deepEqual(inv.resources.map(r=>r.id),['domain/id1'])
  const scoped=await collectMailersendResourcePage(manifest,token,['domain/id1'],at,{fetcher:async(input,init)=>{
    assert.equal(new URL(String(input)).searchParams.get('domain_id'),'id1');return fetcher(input,init)
  }})
  assert.equal(scoped.observations.length,15);assert.ok(scoped.observations.every(p=>p.resourceId.startsWith('domain/id1/event/')))
  assert.ok(!JSON.stringify([page,inv,scoped]).includes('private.example'))
})
test('MailerSend preserves quota and account results on incomplete analytics, denial, and invalid daily reset',async()=>{
  const corrupt=async(input:RequestInfo|URL,init?:RequestInit)=>{
    if(String(input).includes('analytics/date')){
      const data=analytical(new URL(String(input)));delete (data.data.stats[0] as Record<string,unknown>).clicked
      return Response.json(data)
    }
    if(String(input).includes('api-quota'))return Response.json({quota:5,remaining:0,reset:'2026-12-02T00:00:00.000000001Z'})
    return fetcher(input,init)
  }
  const page=await collectMailersendAccountReports(manifest,token,at,{fetcher:corrupt})
  assert.deepEqual(page.sources?.filter(s=>s.status==='unavailable').map(s=>s.id).sort(),['mailersend-api-quota','mailersend-daily-analytics'])
  assert.ok(page.observations.some(p=>p.metricId==='mailersend.account_status'))
  const denied=await collectMailersendResourcePage(manifest,token,['domain/a','domain/b'],at,{fetcher:async(u,i)=>
    new URL(String(u)).searchParams.get('domain_id')==='a'?new Response(null,{status:403}):fetcher(u,i)})
  assert.ok(denied.observations.every(p=>p.resourceId.startsWith('domain/b/')))
  assert.deepEqual(denied.sources?.map(s=>s.status),['unavailable','available'])
})
function domainPage(url:URL,total:number,start:number,ids:string[]){
  const page=Number(url.searchParams.get('page')),endPage=Math.max(1,Math.ceil(total/10))
  const link=(n:number)=>'https://api.mailersend.com/v1/domains?page='+n+'&limit=10'
  return {data:ids.map(id=>({id,name:'private.example'})),links:{first:link(1),last:link(endPage),prev:page===1?null:link(page-1),next:page===endPage?null:link(page+1)},
    meta:{current_page:page,per_page:10,total,from:ids.length?start:null,to:ids.length?start+ids.length-1:null,last_page:endPage}}
}
test('MailerSend pages by native counts; changed totals and unproven membership cannot retire a domain',async()=>{
  const ids=Array.from({length:10},(_,i)=>'id'+i)
  const list=await listMailersendResources(manifest,token,at,async u=>Response.json(domainPage(new URL(String(u)),11,1,ids)))
  assert.deepEqual(list.completedResourcePrefixes,[]);assert.ok(list.nextCursor)
  const ok=await listMailersendResources(manifest,token,at,async u=>Response.json(domainPage(new URL(String(u)),11,11,['id10'])),list.nextCursor)
  assert.deepEqual(ok.completedResourcePrefixes,['domain/']);assert.equal(ok.resources[0]?.id,'domain/id10')
  const drifted=await listMailersendResources(manifest,token,at,async u=>Response.json(domainPage(new URL(String(u)),12,11,['id10','id11'])),list.nextCursor)
  assert.equal(drifted.error,'invalid_response');assert.deepEqual(drifted.completedResourcePrefixes,[])
  for(const modify of [
    (r:ReturnType<typeof domainPage>)=>({...r,links:{...r.links,next:'https://private.invalid/v1/domains?page=2'}}),
    (r:ReturnType<typeof domainPage>)=>({...r,isIncomplete:true}),
    (r:ReturnType<typeof domainPage>)=>({...r,data:[r.data[0],r.data[0]]}),
    (r:ReturnType<typeof domainPage>)=>({...r,meta:{...r.meta,hasNextPage:true}})
  ]){
    const missing=await listMailersendResources(manifest,token,at,async u=>Response.json(modify(domainPage(new URL(String(u)),2,1,['a','b']))))
    assert.equal(missing.error,'invalid_response');assert.deepEqual(missing.completedResourcePrefixes,[])
  }
  const empty=await listMailersendResources(manifest,token,at,async u=>Response.json(domainPage(new URL(String(u)),0,1,[])))
  assert.deepEqual(empty.completedResourcePrefixes,['domain/']);assert.deepEqual(empty.resources,[])
})
test('MailerSend account history and domain history reject false zeros, partial envelopes and dates outside 183 days',async()=>{
  const loads=(alter:(d:ReturnType<typeof analytical>)=>unknown,headers?:HeadersInit)=>
    collectMailersendAccountReports(manifest,token,at,{date:'2026-11-30',fetcher:async u=>Response.json(alter(analytical(new URL(String(u)))),{headers})})
  for(const alter of [
    (d:ReturnType<typeof analytical>)=>({...d,error:'partial'}),(d:ReturnType<typeof analytical>)=>({...d,data:{...d.data,pagination:{next:'more'}}}),
    (d:ReturnType<typeof analytical>)=>({...d,data:{...d.data,stats:[{...d.data.stats[0],sent:'2'}]}}),
    (d:ReturnType<typeof analytical>)=>({...d,data:{...d.data,stats:[{...d.data.stats[0],date:'01796083200'}]}})
  ]){const result=await loads(alter);assert.equal(result.error,'invalid_response');assert.equal(result.observations.length,0)}
  assert.equal((await loads(d=>d,{'content-range':'bytes 0-1/12'})).error,'invalid_response')
  const far=await collectMailersendAccountReports(manifest,token,at,{date:'2026-06-01',fetcher:async()=>assert.fail('outside source window')})
  assert.deepEqual(far.observations,[])
  const rollover=await collectMailersendAccountReports(manifest,token,'2026-11-30T23:59:59Z',{receivedAt:()=> '2026-12-01T00:00:01Z',fetcher:async(u,i)=>{
    if(String(u).includes('/api-quota'))return Response.json({quota:100,remaining:99,reset:'2026-12-02T00:00:00Z'})
    return fetcher(u,i)
  }})
  assert.equal(rollover.observations.find(p=>p.metricId==='mailersend.daily_requests_used')?.periodStart,'2026-12-01T00:00:00.000Z')
  assert.equal(rollover.observations.find(p=>p.metricId==='mailersend.daily_event_count')?.periodStart,'2026-11-29T00:00:00.000Z')
})
test('MailerSend SDK direct continuation rejects a changed domain list within a previously read page',async()=>{
  const {collectMailersendPage}=await import('../mailersend/adapter.ts')
  let changed=false
  const get:typeof fetch=async(u,i)=>String(u).includes('/domains?')?Response.json(domainPage(new URL(String(u)),3,1,changed?['a','x','c']:['a','b','c'])):fetcher(u,i)
  const start=await collectMailersendPage(manifest,token,at,get)
  assert.equal(start.resources?.length,2);assert.ok(start.nextCursor)
  changed=true;const next=await collectMailersendPage(manifest,token,at,get,start.nextCursor).catch(e=>e)
  assert.equal(next.error??next.code,'invalid_response')
  assert.ok(!next.completedResourcePrefixes?.length&&!next.observations?.length)
})
