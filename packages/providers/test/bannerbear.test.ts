import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage} from '../src/index.ts'

const date='2026-12-01T09:00:00.000Z',credentials={apiKey:'fixture-bear'},w='workspace/W0rk51'
const wallet={uid:'W0rk51',workspace:'private-workspace',plan:'Bannerbear Scale 10K',quota:{max:100,current:20,remaining:80},ai_quota:{max:10,current:0.1,remaining:12.9},
 api_key:{name:'private-key',scopes:[],allowed_origins:['https://private.example.invalid']}}
const lists={image_templates:[{uid:'A1',name:'private-design',config:{objects:[{text:'private-text'}]}}],animation_templates:[],workflows:[],
 instant_urls:[{uid:'URL1',render_count:0,max_renders:0,base_url:'private-link',status:'active'}],assets:[{uid:'Asset1',size:853,url:'private-link'},{uid:'Asset2',size:21}]}
function fixture(overrides:Record<string,unknown>={},calls:string[]=[]):typeof fetch{
 const base:Record<string,unknown>={'/v5/account':wallet,...Object.fromEntries(Object.entries(lists).map(([k,v])=>['/v5/'+k+'?page=1',v]))}
 return async(input,init)=>{
  const u=new URL(String(input)),path=u.pathname+u.search;calls.push(path)
  assert.equal(u.origin,'https://api.bannerbear.com');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'manual');assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+credentials.apiKey)
  const value=overrides[path]??base[path];assert.ok(value,path);return value instanceof Response?value:Response.json(value)
 }
}
const collect=(data:Record<string,unknown>={},calls?:string[])=>collectProviderPage('bannerbear',credentials,date,undefined,fixture(data,calls))
test('Bannerbear reads exact standard and fractional AI pools plus paginated workspace assets and capped render links',async()=>{
 const calls:string[]=[],p=await collect({},calls),value=(k:string,id='account')=>p.observations.find(o=>o.metricId==='bannerbear.'+k&&o.resourceId===id)?.value
 assert.equal(calls.length,6);assert.equal(p.error,undefined);assert.deepEqual([value('used_credits'),value('credit_limit'),value('remaining_credits')],['20','100','80'])
 assert.deepEqual([value('ai_used_credits'),value('ai_remaining_credits')],['0.1','12.9']);assert.equal(value('assets',w),'2');assert.equal(value('asset_bytes',w),'874');assert.equal(value('animation_templates',w),'0');assert.equal(value('instant_url_renders',w+'/instant-url/URL1'),'0')
 assert.ok(!p.observations.some(o=>o.kind==='cost'||o.periodStart||o.periodEnd));assert.ok(!JSON.stringify(p).includes('private-'))
})
test('Bannerbear rejects contradictory source evidence, duplicate paginated IDs and incomplete metadata without retiring other families',async()=>{
 const assets=Array.from({length:25},(_,n)=>({uid:'Asset'+n,size:5}))
 const p=await collect({'/v5/assets?page=1':assets,'/v5/assets?page=2':[assets[0]],'/v5/workflows?page=1':[{uid:'workflowId',has_more:true}],'/v5/account':{...wallet,ai_quota:{max:9,current:-1,remaining:0}}})
 assert.equal(p.error,'invalid_response');assert.ok(p.observations.some(o=>o.metricId==='bannerbear.used_credits'))
 for(const key of ['assets','asset_bytes','workflows','ai_used_credits']){assert.ok(!p.observations.some(o=>o.metricId==='bannerbear.'+key));assert.ok(!p.refreshMetricIds?.includes('bannerbear.'+key))}
})
test('Bannerbear applies V5 scopes before optional reads and never retries a failed V5 read on a legacy route',async()=>{
 const calls:string[]=[],p=await collect({'/v5/account':{...wallet,api_key:{scopes:['assets:read']}}},calls)
 assert.deepEqual(calls,['/v5/account','/v5/assets?page=1']);assert.equal(p.error,undefined);assert.equal(p.sources?.find(s=>s.id==='bannerbear-v5-workflows')?.error,'unauthorized')
 for(const status of [403,429,500]){const denied:string[]=[];await assert.rejects(collect({'/v5/account':new Response(null,{status})},denied));assert.deepEqual(denied,['/v5/account'])}
})
test('Bannerbear authenticates legacy key only after a definitive V5 rejection and separates current project from master inventory',async()=>{
 const calls:string[]=[],p=await collect({'/v5/account':new Response(null,{status:401}),'/v2/account':{api_usage:0,api_quota:30,current_project:{templates:2}},'/v2/projects?page=1':[{uid:'PROJ1',templates:2,image_proxy:false,web_sessions:true}]},calls)
 assert.deepEqual(calls,['/v5/account','/v2/account','/v2/projects?page=1']);assert.equal(p.error,undefined)
 const val=(key:string,id:string)=>p.observations.find(o=>o.metricId==='bannerbear.'+key&&o.resourceId===id)?.value
 assert.equal(val('current_project_templates','project/current'),'2');assert.equal(val('project_templates','project/PROJ1'),'2');assert.equal(val('project_image_proxy_enabled','project/PROJ1'),'0');assert.equal(val('used_credits','account'),'0');assert.ok(!p.observations.some(o=>o.metricId==='bannerbear.remaining_credits'||o.periodStart))
})

test('Bannerbear requires a short native page before claiming totals and preserves missing size and cap metrics independently',async()=>{
 const group=(n:number)=>Array.from({length:25},(_,i)=>({uid:'Asset'+(25*n+i),size:1}))
 const p=await collect({'/v5/assets?page=1':group(0),'/v5/assets?page=2':group(1),'/v5/assets?page=3':group(2)})
 assert.equal(p.error,'response_too_large');assert.ok(!p.refreshMetricIds?.includes('bannerbear.assets'))
 assert.ok(!p.observations.some(o=>o.metricId==='bannerbear.assets'))
 const end=await collect({'/v5/assets?page=1':group(0),'/v5/assets?page=2':[]})
 assert.equal(end.observations.find(o=>o.metricId==='bannerbear.asset_bytes')?.value,'25')
 const gaps=await collect({'/v5/assets?page=1':[{uid:'Asset1'}],'/v5/instant_urls?page=1':[{uid:'Z',render_count:0}]})
 assert.ok(gaps.observations.some(o=>o.metricId==='bannerbear.assets'&&o.value==='1'))
 assert.ok(!gaps.refreshMetricIds?.includes('bannerbear.asset_bytes'));assert.ok(!gaps.refreshMetricIds?.includes('bannerbear.instant_url_render_limit'))
 const cap=await collect({'/v5/instant_urls?page=1':[{uid:'Z',render_count:0,max_renders:null}]})
 assert.ok(cap.refreshMetricIds?.includes('bannerbear.instant_url_render_limit'));assert.ok(!cap.observations.some(o=>o.metricId==='bannerbear.instant_url_render_limit'))
})

test('Bannerbear limited legacy master key can inventory projects independently of project-key access',async()=>{
 const p=await collect({'/v5/account':new Response(null,{status:401}),'/v2/account':new Response(null,{status:403}),'/v2/projects?page=1':[]})
 assert.equal(p.error,undefined);assert.equal(p.observations.length,1);assert.equal(p.observations[0]?.metricId,'bannerbear.visible_projects');assert.equal(p.observations[0]?.value,'0')
 assert.equal(p.sources?.find(s=>s.id==='bannerbear-v2-account')?.error,'unauthorized');assert.ok(!p.refreshMetricIds?.includes('bannerbear.credit_limit'))
})

test('Bannerbear preserves independent native zeros without guessing absent fields or accepting rate limits as balances',async()=>{
 const p=await collect({'/v5/account':{...wallet,quota:{remaining:0},ai_quota:null},'/v5/assets?page=1':new Response(null,{status:429,headers:{'Retry-After':'90'}})})
 assert.equal(p.error,'rate_limited');assert.ok(p.retryAt);assert.equal(p.observations.find(o=>o.metricId==='bannerbear.remaining_credits')?.value,'0')
 for(const key of ['used_credits','credit_limit','ai_used_credits','asset_bytes'])assert.ok(!p.refreshMetricIds?.includes('bannerbear.'+key))
 const calls:string[]=[]
 await assert.rejects(collect({'/v5/account':{...wallet,uid:'wrong/owner'}},calls))
 assert.deepEqual(calls,['/v5/account'])
})
