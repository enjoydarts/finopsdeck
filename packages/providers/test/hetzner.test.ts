import assert from 'node:assert/strict'
import test from 'node:test'
import {findProvider} from '../src/catalog.ts'
import {collectHetznerResourcePage,listHetznerResources} from '../hetzner/adapter.ts'
const m=findProvider('hetzner')!,creds={apiKey:'example'},now='2026-12-01T12:00:00Z'
const pagination=(n:number)=>({page:1,per_page:8,previous_page:null,next_page:null,last_page:1,total_entries:n})
const server={id:8,name:'fixture',included_traffic:null,outgoing_traffic:0,ingoing_traffic:7,location:{name:'fsn1'},server_type:{id:2}}
const price={pricing:{currency:'EUR',vat_rate:'19.00',server_backup:{percentage:'20.00'},server_types:[{id:2,prices:[
  {location:'fsn1',price_hourly:{net:'0.0100',gross:'0.0119'},price_monthly:{net:'3.00',gross:'3.57'},price_per_tb_traffic:{net:'1',gross:'1.19'}}]}]}}
function fixture(body:unknown,pricing:unknown=price):typeof fetch{return async (input,init)=>{
  const u=new URL(String(input));assert.equal(u.origin,'https://api.hetzner.cloud');assert.equal(init?.method,'GET')
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer example')
  if(u.pathname==='/v1/pricing')return pricing instanceof Response?pricing:Response.json(pricing)
  return body instanceof Response?body:Response.json(body)
}}
test('Hetzner isolates nullable current allowance and records actual location prices as native rate gauges',async()=>{
 const page=await listHetznerResources(m,creds,now,fixture({servers:[server],meta:{pagination:pagination(1)}}))
 const get=(key:string)=>page.observations.find(o=>o.metricId==='hetzner.'+key)
 assert.equal(get('outbound_traffic_bytes')?.value,'0');assert.equal(get('inbound_traffic_bytes')?.value,'7')
 assert.equal(get('included_traffic_bytes'),undefined);assert.equal(get('list_hourly_gross')?.value,'0.0119')
 assert.equal(get('list_hourly_gross')?.currency,'EUR');assert.equal(get('list_hourly_gross')?.kind,'gauge')
 assert.deepEqual(page.completedResourcePrefixes,['server/']);assert.ok(page.nextCursor)
})
test('Hetzner contradictory last page cannot retire servers; certified empty can',async()=>{
 for(const r of [{servers:[],meta:{pagination:{...pagination(0),last_page:2,total_entries:12}}},
  {servers:[],meta:{pagination:{...pagination(0),next_cursor:'more'}}},{servers:[],meta:{pagination:pagination(0)},isTruncated:true},Response.json({servers:[],meta:{pagination:pagination(0)}},{status:206})]){
  const bad=await listHetznerResources(m,creds,now,fixture(r));assert.equal(bad.error,'invalid_response')
  assert.deepEqual(bad.completedResourcePrefixes,[]);assert.ok(bad.nextCursor);assert.equal(bad.observations.length,0)
 }
 const p=await listHetznerResources(m,creds,now,fixture({servers:[],meta:{pagination:pagination(0)}}))
 assert.deepEqual(p.completedResourcePrefixes,['server/']);assert.equal(p.observations[0]?.value,'0')
})
test('Hetzner qualifies rates by type and location, keeps current resources during pricing failure, and checks deprecated Link evidence',async()=>{
  const body={servers:[server],meta:{pagination:pagination(1)}}
  for(const pricing of [{pricing:{...price.pricing,server_types:[price.pricing.server_types[0],price.pricing.server_types[0]]}},
    {...price,next_page:2},{pricing:{...price.pricing,next_cursor:'unexpected'}},Response.json({}, {status:429,headers:{'RateLimit-Reset':'1923000100'}})]){
    const p=await listHetznerResources(m,creds,now,fixture(body,pricing))
    assert.deepEqual(p.completedResourcePrefixes,['server/']);assert.ok(p.observations.some(o=>o.metricId==='hetzner.outbound_traffic_bytes'))
    assert.ok(!p.observations.some(o=>o.metricId.includes('list_hourly')));assert.ok(!p.refreshResourceMetrics?.some(s=>s.metricIds.some(m=>m.includes('list_hourly'))));
    assert.ok(p.refreshResourceMetrics?.some(s=>s.metricIds.includes('hetzner.included_traffic_bytes')))
    if(pricing instanceof Response)assert.equal(p.retryAt,1923000100000)
  }
  const p=await listHetznerResources(m,creds,now,fixture(Response.json(body,{headers:{Link:'<https://outside.invalid/v1/servers?page=2>; rel="next"'}})))
  assert.deepEqual(p.completedResourcePrefixes,[]);assert.deepEqual(p.resources,[])
})
test('Hetzner inventories all thirteen project families, filters owned images, and stores only applicable rates and capacity',async()=>{
 const rows:Record<string,object[]>={servers:[],load_balancers:[{id:20,name:'bal',location:{name:'hel1'},load_balancer_type:{id:2,max_services:10},included_traffic:100}],
  volumes:[{id:11,name:'Volume',size:99.25}],primary_ips:[{id:22,name:'Primary',type:'ipv6',location:{name:'hel1'},assignee_id:null,ip:'sensitive-address'}],
  floating_ips:[{id:24,name:'Floating',type:'ipv4',home_location:{name:'hel1'},server:9}],networks:[],firewalls:[],placement_groups:[],certificates:[],zones:[],ssh_keys:[]}
 const rate={net:'1.25',gross:'1.25'},loc={location:'hel1',price_hourly:rate,price_monthly:rate,price_per_tb_traffic:rate}
 const pricing={currency:'USD',vat_rate:'0',image:{price_per_gb_month:rate},volume:{price_per_gb_month:rate},load_balancer_types:[{id:2,prices:[loc]}],
   primary_ips:[{type:'ipv6',prices:[loc]}],floating_ips:[{type:'ipv4',prices:[loc]}]}
 const fetcher:typeof fetch=async input=>{
   const u=new URL(String(input)),field=u.pathname.slice(4),kind=u.searchParams.get('type')
   if(field==='pricing')return Response.json({pricing})
   const all=field==='images'?[{id:10,type:kind,deleted:null,image_size:1.25,disk_size:10},
     {id:12,type:kind,deleted:'2026-11-30T01:00:00Z',image_size:10,disk_size:10}]:rows[field]!
   return Response.json({[field]:all,meta:{pagination:pagination(all.length)}})
 }
 const pages=[];let cursor:string|undefined
 do{const p=await listHetznerResources(m,creds,now,fetcher,cursor);assert.equal(p.error,undefined);pages.push(p);cursor=p.nextCursor}while(cursor)
 assert.equal(pages.length,13);const all=pages.flatMap(p=>p.observations), find=(r:string,k:string)=>all.find(o=>o.resourceId===r&&o.metricId==='hetzner.'+k)
 assert.equal(find('primary-ip/22','ip_assigned')?.value,'0');assert.equal(find('floating-ip/24','ip_assigned')?.value,'1')
 assert.equal(find('floating-ip/24','list_hourly_net'),undefined);assert.equal(find('floating-ip/24','list_monthly_gross')?.value,'1.25')
 assert.equal(find('volume/11','volume_size_gb')?.value,'99.25');assert.equal(find('snapshot/10','list_gb_month_net')?.currency,'USD')
 assert.equal(find('backup/10','list_gb_month_net'),undefined);assert.equal(find('snapshot/10','image_stored_gb')?.value,'1.25')
 assert.equal(find('inventory/snapshot','project_resource_count')?.value,'1');assert.equal(find('load-balancer/20','max_services')?.value,'10')
 assert.ok(all.every(p=>p.kind!=='cost'));assert.ok(!JSON.stringify(pages).includes('sensitive-address'))
})
test('Hetzner validates load-balancer daily coverage, reports exact fractional rates and excludes next-day measurements',async()=>{
 const start='2026-11-30T00:00:00.000Z',end='2026-12-01T00:00:00.000Z',epoch=Date.parse(start)/1000
 const samples=(n:string)=>Array.from({length:288},(_,i)=>[epoch+i*300+0.25,n])
 const fetcher:typeof fetch=async input=>{
   const u=new URL(String(input));assert.equal(u.pathname,'/v1/load_balancers/70/metrics')
   assert.equal(u.searchParams.get('type'),'open_connections,connections_per_second,requests_per_second,bandwidth');assert.equal(u.searchParams.get('start'),start)
   return Response.json({metrics:{start,end,step:300,time_series:{open_connections:{values:samples('8')},
    connections_per_second:{values:samples('12.125')},requests_per_second:{values:[...samples('0'),[epoch+86400,'99']]},
    'bandwidth.in':{values:samples('90').slice(1)}}}})
 }
 const page=await collectHetznerResourcePage(m,creds,['load-balancer/70','volume/1'],now,{fetcher})
 assert.deepEqual(page.observations.map(p=>[p.metricId,p.value,p.unit]),[
  ['hetzner.daily_sampled_peak_open_connections','8','count'],['hetzner.daily_sampled_peak_connections_per_second','12.125','connections_per_second'],
  ['hetzner.daily_sampled_peak_requests_per_second','0','requests_per_second']])
 assert.ok(page.observations.every(p=>p.periodStart===start&&p.periodEnd===end&&p.resourceId==='load-balancer/70'))
 const before=await collectHetznerResourcePage(m,creds,['server/2'],now,{date:'2026-11-01',fetcher:async()=>assert.fail()})
 assert.deepEqual(before.observations,[])
})

test('Hetzner incomplete metrics do not certify a daily peak',async()=>{
 const start='2026-11-30T00:00:00.000Z',end='2026-12-01T00:00:00.000Z',epoch=Date.parse(start)/1000
 const cpu={values:Array.from({length:288},(_,i)=>[epoch+i*300,'99'])},base={start,end,step:300,time_series:{cpu}}
 for(const body of [{next_page:2,metrics:base},{metrics:{...base,meta:{partial:true}}},{metrics:{...base,time_series:{cpu:{...cpu,next_cursor:'more'}}}}]){
  const p=await collectHetznerResourcePage(m,creds,['server/7'],now,{fetcher:async()=>Response.json(body)})
  assert.equal(p.error,'invalid_response');assert.deepEqual(p.observations,[])
 }
})

test('Hetzner rejects partial nested per-GB rates while retaining volume configuration',async()=>{
 const p=await listHetznerResources(m,creds,now,fixture({volumes:[{id:6,name:'data',size:7}],meta:{pagination:pagination(1)}},
   {pricing:{currency:'EUR',vat_rate:'19',volume:{price_per_gb_month:{net:'0.04',gross:'0.0476'},next_cursor:'more'}}}),'volume:1:0:x:0')
 assert.deepEqual(p.completedResourcePrefixes,['volume/']);assert.equal(p.error,'invalid_response')
 assert.ok(p.observations.some(p=>p.metricId==='hetzner.volume_size_gb'));assert.ok(!p.observations.some(p=>p.metricId.includes('list_gb_month')))
})
